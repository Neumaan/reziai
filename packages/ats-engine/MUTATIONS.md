# Mutation verification

The baseline passed 154 tests across 7 suites. 100 of 100 controls failed the named behavioral assertion with the designated diagnostic.

Run with `pnpm --filter @resume-studio/ats-engine test:mutations`. The runner checks the structured diagnostic from the one selected test and removes each isolated source copy. Output is deterministic. To refresh this file, redirect the successful output to a temporary file, then replace this report.

| Control | Designated test | Result |
| --- | --- | --- |
| 01 AND accepts a partial match | AND requirements need every component (conservative conjunction) | Killed |
| 02 Listed evidence promotes to confirmed | skills-list mention is not confirmed evidence | Killed |
| 03 Attestation labels claim authority | attested fact rationale distinguishes unverified labels from authority | Killed |
| 04 Duration ignores negation | negated dated claim does not satisfy duration matching | Killed |
| 05 Overlapping periods added together | overlapping periods and same-period bullets are counted once | Killed |
| 06 Unrelated work counts for duration | unrelated skill duration is not accepted | Killed |
| 07 Replaced essential fields count as preserved | essential fields: replacement withholds and keeps separate findings | Killed |
| 08 Name uncertainty finding removed | missing name produces a contact finding | Killed |
| 09 Essential field findings collapse | essential fields: replacement withholds and keeps separate findings | Killed |
| 10 Required score withholding removed | essential fields: replacement withholds and keeps separate findings | Killed |
| 11 Short non-English blocks exempted | language: short substantive Chinese block withholds quality with zero penalty | Killed |
| 12 Empty structured evidence bypasses original language | language: empty structured evidence still assesses original extraction | Killed |
| 13 Tokenizer version ignored | provenance: tokenizer and profile identity are recorded per assessment | Killed |
| 14 Requirement swallowed as a heading | must have Python is not swallowed as a heading | Killed |
| 15 Degree substring manufactures a qualification | build systems is not a masters degree requirement | Killed |
| 16 Repeats change the score | repeated covered requirement does not change the score | Killed |
| 17 Unassessable requirements enter scoring | boilerplate-only posting withholds the match score | Killed |
| 18 Item count admission removed | oversized document is withheld before processing | Killed |
| 19 Evidence count admission removed | evidence over the limit withholds the match score | Killed |
| 20 Declared page count overrides actual extraction | caller-reported counts are not authoritative over actual inputs | Killed |
| 21 Overall blend changes to 50/50 | approved 70/30 blend is applied as experimental policy evidence | Killed |
| 22 Invalid profile weight silently accepted | invalid weights are rejected with a typed error | Killed |
| 23 Zero-weight withholding removed | zero assessable weight withholds instead of producing a number | Killed |
| 24 Profile name and version fixed in provenance | profile identity and version are reported in provenance | Killed |
| 25 Unsupported authority creates a demonstrated claim | a caller label or forged source cannot confirm a fact | Killed |
| 26 Explicit mention overridden by its bullet container | a mention stays a mention in a bullet container | Killed |
| 27 Duplicate identifiers are admitted | duplicate evidence identities cannot lend an unrelated record to a match | Killed |
| 28 Contradiction ignored | contradictory evidence is explained with its actual sources in any order | Killed |
| 29 Compound duration accepts the first skill | nested duration evaluates each required branch | Killed |
| 30 Disjoint alternatives pool duration | duration alternatives cannot pool disjoint periods | Killed |
| 31 An education alternative discards other branches | education and experience alternatives use the same qualification expression | Killed |
| 32 Postposed skill negation ignored | negation applies after the qualification and stops at a new clause | Killed |
| 33 Negation leaks across clauses | negation applies after the qualification and stops at a new clause | Killed |
| 34 A Skills heading exempts substantive prose | prose language eligibility is independent of section and evidence placement | Killed |
| 35 Short Latin-script prose bypasses eligibility | short unsupported prose and unsupported posting language cannot score | Killed |
| 36 Unsupported posting language is scored | short unsupported prose and unsupported posting language cannot score | Killed |
| 37 Name script changes readability points | personal-name script cannot change a readability deduction | Killed |
| 38 Whitespace qualifies as extracted text | whitespace-only extraction withholds all scores | Killed |
| 39 Incomplete weight maps accepted | incomplete or malformed profiles throw the documented typed error | Killed |
| 40 Arithmetic-extreme finite weights admitted | finite but excessive weights are rejected before arithmetic | Killed |
| 41 Different configurations share provenance | profile identity binds the effective configuration and ignores key order | Killed |
| 42 Per-item text budget bypassed | individual and aggregate text work are bounded at admission | Killed |
| 43 Aggregate evidence text budget bypassed | individual and aggregate text work are bounded at admission | Killed |
| 44 Equivalent requirement wording counts twice | assessable requirement dedup preserves original context and source spans | Killed |
| 45 Unverifiable statements distort the scoring denominator | benefits and unassessable conditions earn no credit or denominator weight | Killed |
| 46 Evidence selection depends on input order | weaker evidence cannot displace stronger evidence in any input order | Killed |
| 47 Near-duplicate comparisons skip work accounting | near-duplicate comparison observes the work budget | Killed |
| 48 Expression depth unbounded | excessive expression depth stays unassessable even with matching text | Killed |
| 49 Reconstructed line length unbounded | a reconstructed line cannot exceed the line character ceiling | Killed |
| 50 Unicode script and sentence coverage pooled | a substantive second sentence cannot borrow English coverage from the first | Killed |
| 51 Over-count input gets inspected | the item count gate runs before inspecting item properties | Killed |
| 52 Aggregate document text is admitted | individual and aggregate text work are bounded at admission | Killed |
| 53 Reordered evidence changes coverage provenance | multiple unsupported evidence blocks cite a stable source under permutation | Killed |
| 54 Education field is inferred across unrelated text | a specific degree field and completion must be evidenced by that degree | Killed |
| 55 Contradictory dates admitted | contradictory present and fixed-end dates are inadmissible | Killed |
| 56 Duplicate input segments bypass the admission budget | posting segment limits apply before duplicate collapse | Killed |
| 57 Inverted evidence credit admitted | valid profile limits preserve finite scores and ordered evidence credit | Killed |
| 58 Post-admission profile mutation changes scoring | accepted profiles are snapshotted before inspecting assessment inputs | Killed |
| 59 Another actor’s work demonstrates the candidate’s skill | a colleague’s use does not demonstrate the candidate’s skill | Killed |
| 60 Commas hide unsupported prose | a substantial comma-delimited clause has independent language eligibility | Killed |
| 61 Structured dates overwrite the cited source dates | cited source dates must agree with structured dates | Killed |
| 62 Coverage depends on capitalization and em dashes | case and dash separators do not bypass substantive language eligibility | Killed |
| 63 Coordination invents a candidate subject | an omitted subject preserves third-party attribution | Killed |
| 64 Generic duration bypasses actor and predicate checks | generic professional experience applies the same attribution rule | Killed |
| 65 Coursework proves a completed degree | a degree requirement needs evidence of credential completion | Killed |
| 66 Unicode apostrophes hide contradictory evidence | punctuation normalization preserves negation and the original evidence references | Killed |
| 67 A bare comma invents alternatives | comma-only skill lists never invent alternative qualifications | Killed |
| 68 Equivalent associative groups score twice | associative and commutative expressions collapse without losing spans or distinct thresholds | Killed |
| 69 Skills metadata bypasses language eligibility | an evidence kind never exempts unsupported prose | Killed |
| 70 A short comma clause bypasses language eligibility | short mixed prose clauses cannot borrow English eligibility | Killed |
| 71 Name eligibility depends on script and character count | corroborated names preserve eligibility across scripts and length | Killed |
| 72 Structured language coverage invents document coordinates | uncovered structured blocks identify the actual evidence without document coordinates | Killed |
| 73 Shared mutable qualification escapes through the public result | public qualification mutation cannot affect later assessments | Killed |
| 74 Published catalog entries are mutable | nested public results and registries cannot affect subsequent assessments | Killed |
| 75 Document traversal bypasses the aggregate meter | the aggregate meter rejects collections before traversing low-budget documents | Killed |
| 76 Evidence traversal bypasses the aggregate meter | match admission meters evidence traversal before reading or parsing records | Killed |
| 77 Compact dashes hide a technical-subject denial | a compact dash still binds a denial to its technical subject | Killed |
| 78 A relative clause borrows the main clause actor | explicit subject changes and candidate collaboration preserve attribution | Killed |
| 79 A coordinated predicate escapes its relative-clause actor | a relative clause keeps its actor across an omitted coordinated subject | Killed |
| 80 A participial modifier borrows candidate authority | participial attachment to another actor remains unconfirmed | Killed |
| 81 Subordinate while actor boundary removed | subordinate clauses with different actors cannot confirm candidate skills | Killed |
| 82 Contrastive negation leaks onto preceding skill | local contrastive negation targets only its operand and preserves candidate duration | Killed |
| 83 Future credential date check removed | prospective and future-dated credentials do not confirm completion at reference date | Killed |
| 84 Bottom-up canonicalization skips inner collapse before outer flatten | bottom-up canonicalization collapses nested equivalence without inflating weight | Killed |
| 85 Header prose exempted as personal name | header prose is not exempted as a personal name without explicit identity | Killed |
| 86 Pipe separator bypasses language eligibility | pipe and slash separators enforce independent clause language eligibility | Killed |
| 87 Unicode non-breaking hyphen rejected in personal names | Unicode name punctuation and combining marks preserve scoring eligibility | Killed |
| 88 Posting admission charges quadratic work instead of linear | clause scanning and work accounting scale linearly across long inputs | Killed |
| 89 Direct language assessment enables document pipe-header exemption | structured evidence never inherits document pipe-header exemptions | Killed |
| 90 Structured evidence blocks in document coverage inherit pipe-header exemption | structured evidence with pipe-header shape withholds document quality with exact evidenceId | Killed |
| 91 Work measurement relaxes exactness | measured work is exact: one unit below the limit withholds | Killed |
| 92 Measurement changes assessment policy | work measurement leaves assessment semantics unchanged | Killed |
| 93 Scaling bound check removed | deterministic scaling verification detects quadratic growth | Killed |
| 94 Fixture governance drops the synthetic declaration | fixture corpus governance invariants hold | Killed |
| 95 Empty metric categories report a misleading zero rate | empty metric categories report null rate with explicit denominators | Killed |
| 96 Provenance comparison ignores the corpus version | provenance comparison refuses incompatible versions | Killed |
| 97 Baseline gate tolerates unexplained work overruns | baseline gate detects work-budget and complexity regressions | Killed |
| 98 Metric regressions concealed by the gate | baseline gate detects metric regressions and never rewrites the baseline | Killed |
| 99 Scaling ladders stop graduating by doubling | committed scaling ladders stay linear within the doubling bound | Killed |
| 100 Baseline gate ignores unexplained work loss | baseline gate detects work-budget and complexity regressions | Killed |
