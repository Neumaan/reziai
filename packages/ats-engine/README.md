# Resume Studio ATS engine

C-1 is an isolated experimental package for RS-007, RS-012 and RS-014. It uses supplied extraction and evidence fixtures and runs without I/O, clocks, randomness or runtime dependencies. The only workspace integration is discovery by the existing typecheck and test tasks.

## Assessment contract

- `assessDocument` validates the experimental profile and positioned input before scoring. Technical readability uses independently observable extraction evidence. Writing quality uses the original reconstructed text, and structured evidence can add language coverage constraints. The overall score requires both dimensions and uses the experimental 70/30 blend. Expected essential fields use explicit synthetic preservation verdicts. Loss, replacement, and unknown preservation withhold the overall and affected fixture results.
- `assessMatch` separates requirements, responsibilities, benefits, eligibility conditions and unrecognized statements. A bounded grammar represents AND, OR, skill, skill-specific or explicitly generic duration, and education. Unsupported wording is available for review with its original span and excluded from scoring. Equivalent grammar-supported requirements keep all source spans and the strongest explicit priority. The scorer withholds when no supported requirements carry weight.
- The matcher distinguishes a textual mention, a contextual resume claim and unverified fact metadata. “Confirmed” in a match describes support in supplied resume text. `attested-fact` and `verified-fact` are unverified fixture labels here. Neither a label nor a reference supplied alongside it grants RS-011 authority. Duplicate evidence IDs and malformed evidence withhold. Conflicts cite the actual positive and negative sources and remain ambiguous. OR considers each alternative independently. Duration merges only valid elapsed dates attached to that skill’s affirmative evidence.
- English scoring eligibility follows the original substantive blocks and their clauses. Technical identifiers and compact contact/name candidates are handled under narrow exemptions. A section label or bullet marker grants no exemption. The detector withholds unsupported or inconclusive content, and technical readability can remain available independently. Name presence inferred from extraction is informational and carries zero points. This heuristic and word segmentation are experimental, with no Unicode word-boundary conformance or multilingual scoring qualification.
- The profile is a closed, immutable snapshot with all required weights, thresholds and limits. Credits must follow evidence and requirement ordering. Effective identity is the canonical serialization of the resolved settings and the engine, tokenizer, detector and taxonomy versions. Caller-assigned version labels are recorded separately. Weight ceilings, normalized score arithmetic and a validated denominator keep available scores finite and within 0–100.

## Supported interpretation

- Resume bullets may start with a recognized past-action predicate, a recognized role descriptor, or an explicit first-person subject. Coordinated predicates inherit their subject and unresolved attribution. An explicit first-person subject can establish a new candidate clause. Third-party and subordinate clauses provide no candidate demonstration or elapsed duration. Ambiguous actor or predicate attachment stays unconfirmed.
- Negation normalizes typographic apostrophes and dashes for parsing while output references retain the original evidence IDs and text. Coordinate continuations can retain a denial. Contrast and sentence boundaries end a local denial. A conflict cites its actual sources. Education support requires a completed award statement or a credential-shaped education entry without incomplete, future, or coursework qualifiers. Denying a higher degree does not contradict a different completed degree.
- A supported comma-only skill list is conjunctive. Explicit OR and established alias punctuation retain their meaning. Parentheses group supported expressions. Canonical identity flattens only nested groups with the same operator and sorts and deduplicates their operands. Different operators, credential fields and minimum durations keep distinct identities. Unresolved wording and attachment stay ambiguous.
- Coverage uses the same content rule for all structured evidence kinds. It treats exact registered identifiers and identifier lists as incidental and checks substantive clauses separately where delimiters or contrasting language markers provide evidence. A contact-corroborated name candidate uses a script-neutral shape and has no readability deduction. Name inference remains heuristic, including for short unpunctuated prose near contact data. Coverage references identify either a positioned extracted line or a structured evidence ID.
- Output values with mutable descendants are call-owned. Structured date records are copied, and published catalog entries, taxonomy entries and profile snapshots are frozen. Changing a returned tree, finding, source reference or provenance record leaves later assessments unaffected.

## Bounds and fixture authority

The default profile caps item count, page ordinal, text per item and reconstructed line, aggregate document and evidence text, evidence count, and original posting segments. The qualification grammar caps expression depth and node count. The input work debit starts before collection traversal. Hard count and character limits apply alongside it. The deterministic counter charges validation and date parsing, position sorting and line work, normalization and language scans, qualification parsing and canonicalization, matching, and near-duplicate comparisons. The counter uses stage-based units to bound work rather than estimating elapsed time. Exact duplicates are indexed and repeated hits do not accumulate all pairs. Over-limit inputs receive an explained unavailable result. If writing work expires after readability succeeds, readability remains available.

Profile bounds are tunable experimental inputs beneath fixed implementation ceilings. These ceilings describe the current computation, not release resource policy. Production scoring policy belongs to RS-003. Authoritative factual provenance belongs to RS-011. Production preservation and delivery require RS-017 validation of the actual bytes and synced revision. The fixture verdict seam makes no claim of authoritative file validation.

## Verification

```sh
pnpm --filter @resume-studio/ats-engine typecheck
pnpm --filter @resume-studio/ats-engine test
pnpm --filter @resume-studio/ats-engine test:mutations
```

See [checkpoint evidence](VERIFICATION.md) and [mutation results](MUTATIONS.md).

## Checkpoint dependencies

- **C-1** · Isolated experimental engine, subject to exact-head independent acceptance and product-owner merge approval.
- **C-2** · Development-only fixture corpus, reproducible benchmarks and evaluation infrastructure after authorized C-1 merge.
- **C-3** · Coordinated RS-003 scoring-profile integration after commercial topic 10.2 approval.
- **C-4a** · Independently qualified extraction adapters for PDF.js worker output and bounded DOCX reads.
- **C-4b** · Product wiring after applicable approvals. Approved RS-007 describes a free checker. Any change to public-versus-paid policy requires an approved product decision.
- **C-5** · Separately approved locked 60-case validation protocol, with approved case set, job families, reviewers, and rubric freeze before blind evaluation. The approved pairwise ranking acceptance target is at least 90% on clear consensus comparisons. The public gate also requires zero reproducible unfair deductions confirmed by both reviewers.
- **C-6** · Paid assessment and authoritative export integration after applicable RS-014 and RS-017 approvals.

Topics 10.2, 10.13 and 10.14 require approved specifications for their production behavior. Scoring weights, job families, locked-set governance and revised checker policy remain open for the appropriate owners. Benchmark and ranking qualification belong to later checkpoints.
