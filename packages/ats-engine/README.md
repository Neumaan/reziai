# @resume-studio/ats-engine — isolated prototype (checkpoint C-1)

Deterministic, explainable ATS assessment engine prototype for RS-007/RS-012/RS-014. **Isolated: not wired to any production route, browser surface, entitlement or export path.**

## Layers

| Layer | Module | What it does |
| --- | --- | --- |
| Foundations | `unicode.ts`, `language.ts`, `taxonomy.ts`, `dates.ts`, `sections.ts` | NFKC lookup keys, script classification, UAX #29-style tokenization, deterministic English-coverage detection (zero-deduction withholding), curated skill taxonomy with alias/context rules, date parsing/chronology, section/contact detection. |
| A — Document readability | `readability.ts` | Line reconstruction from positioned items; extraction/reading-order/section/field/formatting checks; withholding conditions (encrypted, image-only, out-of-bounds). |
| B — Structure & quality | `quality.ts` | Content blocks; summary/weak-verb/length/quantification/repetition/duplicate/chronology/stuffing checks; language coverage report. |
| C — Requirement extraction | `requirements.ts` | Span-traceable posting segmentation; mandatory/preferred classification; skill/experience/education/eligibility categorization; ambiguity marking (never invents requirements). |
| D — Evidence matching | `matching.ts` | Approved four statuses (confirmed/related/ambiguous/missing); negation handling; stuffing-aware confirmation; experience-duration and education-level matching; related-taxonomy suggestions. |
| E — Scoring | `scoring.ts` | Versioned profile-driven deductions; independent 0–100 dimension scores; approved 0.70/0.30 overall blend; weighted match coverage with strength factors; deduction deduplication. |
| F — Findings | `findings.ts` | Versioned catalog; export-blockers-first ordering. |

## Approved invariants enforced by tests

- Empty/malformed/encrypted/image-only inputs → explained withholding, never a guessed score.
- Essential-field loss in export → **all** affected + overall scores withheld (RS-014).
- Non-English substantive blocks → quality+overall withheld with zero coverage penalty (RS-007 Q18).
- Repeated keywords earn no extra credit; stuffed bullets flagged, not rewarded.
- Negated mentions are ambiguous, never confirmed.
- Same input + same profile → identical output (reproducibility).
- Irrelevant formatting shifts don't change scores.
- Career gaps and concurrent roles are never flagged (fairness).
- Every requirement is a verbatim posting span (no invented requirements).

## Gates before any production use

1. Product-owner approval of frozen rubric/weights after the independent 60-case validation protocol (RS-007 launch gate: ≥90% ranking agreement, zero unfair deductions).
2. Profile moves into the RS-003 configuration contract (typed policy, versioned).
3. Browser boundary check compliance (`scripts/boundaries.test.mjs`) — package currently imports nothing outside its own `src/`.
4. Extraction adapters (PDF.js in-browser worker, server DOCX reader) land behind the `ExtractedDocument` interface; no production route may consume this package until then.

## Run

```bash
pnpm --filter @resume-studio/ats-engine typecheck
pnpm --filter @resume-studio/ats-engine test
```

No dependencies. Node ≥22 (uses `--experimental-strip-types` test runner like sibling packages).
