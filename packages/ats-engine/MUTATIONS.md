# Mutation-control results

Baseline: all behavioral suites pass (57 tests across 3 files) before mutation. Each mutation runs in an isolated package copy; a mutation is KILLED when the designated test fails for the expected reason.

Run: `pnpm --filter @resume-studio/ats-engine test:mutations`

Last run: 2027-01-01T22:45:55.341Z

| Mutation | File | Killed by | Result |
| --- | --- | --- | --- |
| 01 AND evaluated as OR | src/matching.ts | AND requirements need every component | KILLED |
| 02 related evidence promoted to confirmed | src/matching.ts | skills-list mention is not confirmed evidence | KILLED |
| 03 candidate-attestation provenance ignored | src/matching.ts | attested fact rationale distinguishes candidate attestation | KILLED |
| 04 negation bypassed in duration matching | src/matching.ts | negated dated claim does not satisfy duration matching | KILLED |
| 05 overlapping periods counted multiple times | src/matching.ts | overlapping periods and same-period bullets are counted once | KILLED |
| 06 unrelated skill duration accepted | src/matching.ts | unrelated skill duration is not accepted | KILLED |
| 07 essential-field replacement accepted | src/index.ts | essential fields: replacement withholds and keeps separate findings | KILLED |
| 08 name-loss detection removed | src/readability.ts | missing name produces a contact finding | KILLED |
| 09 multiple field-loss findings collapsed | src/scoring.ts | essential fields: replacement withholds and keeps separate findings | KILLED |
| 10 required withholding bypassed | src/index.ts | essential fields: replacement withholds and keeps separate findings | KILLED |
| 11 short substantive non-English blocks exempted | src/language.ts | language: short substantive Chinese block withholds quality | KILLED |
| 12 empty structured evidence bypasses original extraction coverage | src/index.ts | language: empty structured evidence still assesses original extraction | KILLED |
| 13 tokenizer provenance ignored | src/version.ts | provenance: tokenizer and profile identity are recorded | KILLED |
| 14 mandatory requirement discarded as a heading | src/requirements.ts | must have Python is not swallowed as a heading | KILLED |
| 15 incidental substring converted into a qualification | src/degrees.ts | build systems is not a masters degree requirement | KILLED |
| 16 duplicate requirements increase the score | src/requirements.ts | repeated covered requirement does not change the score | KILLED |
| 17 non-assessable requirements scored | src/scoring.ts | boilerplate-only posting withholds the match score | KILLED |
| 18 document-size rejection removed | src/index.ts | oversized document is withheld before processing | KILLED |
| 19 evidence-unit limit bypassed | src/index.ts | evidence over the limit withholds the match score | KILLED |
| 20 caller-reported counts trusted over actual inputs | src/index.ts | caller-reported counts are not authoritative over actual inputs | KILLED |
| 21 approved 70/30 blend replaced with 50/50 | src/scoring.ts | approved 70/30 blend is applied as experimental policy evidence | KILLED |
| 22 invalid profile weights accepted | src/profile.ts | invalid weights are rejected with a typed error | KILLED |
| 23 zero-denominator withholding removed | src/scoring.ts | zero assessable weight withholds instead of producing a number | KILLED |
| 24 effective profile provenance replaced with a fixed version | src/index.ts | profile identity and version are reported in provenance | KILLED |
