# Resume Studio product requirements

**Status** V1.0 scope agreed · Implementation underway · Release approval pending · **Research snapshot** 12 December 2026  
**Scope** Commercial web SaaS · **Working name** Resume Studio

## 1. Vision, mission, and positioning

**Vision.** Every candidate can submit a clear application that accurately represents their experience and review what hiring software can extract from their files.

**Mission.** Help job seekers turn real work, coursework and projects into role-specific applications they can explain in an interview.

**Positioning.** Resume Studio helps candidates tailor a resume to a specific job, see the source behind every AI-proposed claim, and check the exact PDF or Word file before sending it.

### Problem and product decisions

Candidates repeatedly translate the same work into the language of different postings. Keyword tools identify omissions with varying context, AI can inflate facts, and a document can look correct while its extracted text loses dates, contact details or reading order. Rezi, Enhancv, Kickresume, Huntr and others already offer versions of targeting, editable proposals or scoring. Resume Studio combines evidence review and file inspection in one uninterrupted application workflow. Willingness to switch and pay is a hypothesis. [Rezi audit](research/rezi-teardown.md) · [Customer evidence](research/voice-of-customer.md) · [Competition](research/competitors.md)

| Decision | Proposed scope |
| --- | --- |
| First customers | Eligible candidates across career stages in verified markets. Start acquisition with English-language internship, early-career, software, and data use cases. |
| Route to market | A synthetic guided demo, browser-only file inspection, and an individual one-time 30-day pass. Signed-in candidates retain read-only recovery and personal data backup and deletion after expiry under the published retention policy. |
| Product foundation | Evolve the Vite/React prototype into a production-grade AI resume builder. See the [V1.0 feature scope](PRODUCT-INTERVIEW.md#first-paid-release-scope), [production architecture](REZI-ARCHITECTURE.md), and [execution plan](EXECUTION-PLAN.md). |
| Initial persistence | Store authoritative resumes, fact history, and revisions in the hosted candidate account. Use an account-scoped browser cache for local editing and recovery. |
| Scope of automated assessment | Show independently validated, job-independent scores for technical readability, basic resume quality, and their weighted overall ATS assessment. Offer a separate paid job match score out of 100 for a selected posting. Measure hiring outcomes through opt-in, observational feedback. |
| Release strategy | Launch V1.0 as soon as all its gates pass. Use early revenue, paid customer feedback, and observed usage and costs to prioritize later versions. Estimate delivery after dependencies and scope are sized. |

### Personas and jobs to be done

| Persona | Job to be done | Success signal | Release |
| --- | --- | --- | --- |
| Student and new graduate | Explain their own contribution to a course, internship, hackathon or volunteer project in credible terms. | A supported bullet ties an individual action and result to a posting requirement. [NACE entry-level survey summary](https://www.naceweb.org/talent-acquisition/trends-and-predictions/the-entry-level-edge-what-employers-want-to-see-on-student-resumes) | V1.0 acquisition priority |
| Early-career software/data professional | Target several related roles efficiently while preserving a complete base resume. | A role-specific copy with a correct file and a record of which experience supported the changes. | V1.0 acquisition priority |
| Career switcher or returning worker | Recognize transferable evidence and see qualifications still missing. | An honest match explanation, user-confirmed transferable phrasing and an actionable gap. | V1.0 |
| Mid-career or senior specialist | Prioritize relevant depth without dropping accurate chronology and hard-earned credentials. | Readable multi-page exports, explicit gaps, defensible scope and meaningful version history. | V1.0 |
| International applicant | Adapt language and layout to the target employer and country. | An appropriate A4/Letter export, then verified locale presets and review of translated facts. | V1.0 paper sizes and multilingual exports. Further locale presets later. |
| Coach, bootcamp, university or workforce team | Give candidates consistent feedback while respecting consent and access boundaries. | A review invitation, evidence-aware feedback, candidate-controlled sharing and aggregate cohort activation. | Later institutional version |

### Goals and non-goals

- **V1.0 goals.** Create or import a resume, tailor it from a pasted posting, review evidence-backed AI edits and GitHub project findings, interpret an independently validated ATS score, download validated PDF and DOCX, and recover account-owned work.
- **Later versions.** Introduce text-based mock interviews, live job discovery, recruiter outreach, institutional sponsorship, and direct Auto Apply. Treat application packages, cover letters, guided handoff, and tracking as follow-up capabilities. Assign versions and dates after prioritization.
- **Version availability.** Publish and sell the approved V1.0 offer with the capabilities available at checkout. Defer all other releases, including their specifications, implementation, infrastructure and feature flags. Later releases retain their own acceptance criteria. [Release index](SPEC-INDEX.md)
- **Configuration compliance.** Every V1.0 feature uses the authoritative [RS-003 configuration contract](docs/specs/v1.0/RS-003.md) and meets the [configuration definition of done](EXECUTION-PLAN.md#definition-of-done).
- **Product non-goals.** Invented work history or credentials, hidden keyword stuffing, employer-facing candidate ranking, collection of protected traits, impersonation, and reuse of Rezi assets or wording.

## 2. Outcomes and measurement

All values are **[PROPOSED TARGETS]**. Instrument denominator, market, device, source and time window. Report count, consent coverage and intervals. A pilot of 50 paid accounts is directional. Metrics include failed and pending states under their published definitions.

| Metric | Definition | Initial target |
| --- | --- | --- |
| Primary activation | New paid accounts with a valid PDF or DOCX handed to the browser within 24 hours ÷ all new paid accounts with 24-hour observation. A valid handoff passes essential artifact checks. | ≥65% of first 50 paid accounts |
| Tailoring completion | Paid accounts that attach a posting and hand off a passing targeted export in the same session ÷ paid accounts starting targeting. | ≥60% in first 50 eligible targeting sessions |
| Time to value | Median active user time from first import/blank start to first passed targeted export for users with a usable existing resume. Track timeouts and abandonments separately. | ≤10 minutes in moderated pilot, then instrument distribution |
| Conversion | Confirmed first purchases within seven days ÷ unique eligible visits completing the synthetic demo or local checkpoint, by channel. | ≥5% after 300 qualified completion events and seven-day follow-through |
| Retention | Paid adopters with a separate meaningful edit, targeted export or AI review on days 8–30 ÷ activated paid adopters with complete observation. Measure paid repurchase by day 60 separately. | ≥25% D8–30 activity, ≥15% 60-day repurchase |
| NPS | % promoters (9–10) minus % detractors (0–6), once per user seven days after first export. | ≥+25 with ≥50 survey responses. Report response rate |
| ATS-score uplift proxy | Paired change in Resume Studio's versioned **document readiness score** before and after review, for the same user and posting with baseline headroom. Report sample, ceilings and file types. Also report strict field and order pass rates. | Median ≥10 points for eligible baselines ≤85. Target ≥98% clean essential field/order recall across supported export fixtures and zero essential loss on release fixtures |
| Evidence integrity | Human-adjudicated material claims unsupported by associated evidence, plus count of accepted AI proposals with complete provenance. | Zero unsupported material claims in release suite and 100% accepted AI material claims with source IDs. Monitor field feedback and separately audit consented samples after launch. |
| Economics and support | Confirmed revenue less provider fees, refunds, AI, infrastructure and variable support. Normalize by pass and by 60-day acquired cohort. | ≥75% modeled contribution margin, then measure it. Target ≤5 refund requests per 100 purchases and ≤1 business-day initial response during pilot |

**Readiness rubric.** Version and expose each check, weight, and observed result. Proposed weights are 40 points for essential text, Unicode and link checks, 25 for section/role/date order, 20 for structure and visible readability constraints, and 15 for completeness. Missing essential text blocks a passing file even with a high subtotal. Report role evidence coverage independently as confirmed posting requirements / applicable explicit requirements. Excluded or uncertain rows remain visible with reasons. Text-only checks show “file inspection pending” and report no artifact score until built. Persist cohort score version with metric event. A score is an internal comparison over fixed inputs and rubric. Field mapping and screening depend on employer configuration. Interview conversion is an observational follow-up with consent. [Workday resume parsing](https://doc.workday.com/admin-guide/en-us/human-capital-management/recruiting/candidates/set-up-prospects-and-candidates/hdc1552497830785.html) · [Lever parsing](https://help.lever.co/s/article/Understanding-Resume-Parsing) · [Greenhouse parsing](https://support.greenhouse.io/hc/en-us/articles/200989175-Unsuccessful-resume-parse)

## 3. Functional scope and acceptance criteria

### V1.0 · First paid release

| ID and feature | User story | Acceptance criteria |
| --- | --- | --- |
| P0-01 · Demo, plans, and local checker | As a visitor, I can evaluate the result before entering payment details. | A synthetic posting and resume show source evidence, one before/after bullet, and extracted text. A separate PDF tool checks the original file in the browser without an account, server upload, or hosted AI. Display technical readability, basic resume quality, and the overall ATS assessment separately, each out of 100, alongside extracted text and basic findings. Technical readability covers extraction, reading order, section structure, basic field detection, and formatting. Basic resume quality covers content completeness, bullet quality, repetitive wording, and other validated, measurable writing practices. Evaluate each dimension in full with its own rubric. Start development of the overall assessment at 70% readability and 30% quality. Independently validate both rubrics and the final combination weights before public release. The same PDF and engine version produce identical job-independent results. If essential content cannot be reliably assessed, explain and withhold every affected score. The overall assessment requires both dimension scores. Keep the file and results in the browser session for import continuation when available. Checkout carries only a generic continuation intent. Record result class only with consent. Display included units, expiry, region, refund and recovery terms before checkout. |
| P0-02 · Accounts and purchase | As a candidate, I can pay once and reliably receive access. | Verified identity maps to an internal ID. Server creates checkout from a published catalog version, validates money/currency, and grants 30 UTC days on verified completed payment. Redirect leaves payment pending until verified. Duplicate, delayed, out-of-order, expired, failed, refund and chargeback cases resolve without double grants. Headline price and final totals are distinguishable. |
| P0-03 · Import and correction | As a candidate, I can reuse a text PDF, DOCX or pasted resume. | After the server verifies payment and activates the 30-day pass, **Edit this resume** from the free checker opens import review. Reuse the original PDF automatically if available and retain available checker findings for that file. If the PDF is gone, prompt the candidate to select it again. A missing file or failed import can be retried under the same active pass without another payment. The browser worker enforces bounded content, file magic and archive budgets, classifies suspect fields, shows original text alongside structured fields, and preserves unmatched text in review. The candidate confirms, edits or ignores fields before saving and entering the editor. Image-only or protected input falls back to Paste or Blank with actionable feedback. |
| P0-04 · Structured editor | As a candidate, I can build a readable resume and change it safely. | Blank drafts, file or text imports, and drafts started from confirmed public GitHub project evidence all use the same editor and resume schema. Supports contact, summary, experience, projects, education, skills and certifications. Offers ordered entries, optional sections, dates and links. An original one-column layout supports Letter/A4 and space controls. Keyboard reorder alternative, save states and crash/refresh recovery. Old prototype drafts and backups load by validated, reversible migration. |
| P0-05 · Posting and role copy | As a candidate, I can tailor while preserving the source. | Paste posting, optional company/title and source link as metadata. Show timestamp and extracted requirements with source spans and user correction. Show eligible paying candidates a separate job match score out of 100 for the selected posting, with a requirement-level evidence breakdown. Withhold the match score and explain why if essential inputs cannot be assessed reliably. Create a role copy pinned to base revision and posting revision. Edits to a copy never mutate base or sibling copies. A candidate can skip targeting and export a general resume. |
| P0-06 · Evidence and gaps | As a candidate, I know which claims I can defend. | View each posting requirement with confirmed, transferable, missing or needs confirmation evidence and review confidence. Evidence stores source record and provenance type. A user can add scope, action or outcome in their own words. Preserve section/role boundaries and deduplicate aliases. Missing qualifications remain gaps or questions until supported. |
| P0-07 · Evidence-backed AI writing and assistance | As a candidate, I can build and refine my resume using individual actions or a conversation inside the editor. | Both entry points share the same AI services, tools, resume schema, and confirmed facts. Support conversational resume drafting, bullet generation and rewriting, summary drafting, job-specific tailoring, explanations of current ATS findings, prompt-based edits, and focused questions for missing facts. Show a diff and source references before applying changes. Require separate confirmation for new or strengthened material claims and explicit approval of edits against the current revision and fact versions. Applied changes are reversible through the editor. Provider failure or quota exhaustion preserves the draft and deterministic tools. |
| P0-08 · Validated document exports | As a candidate, I can download a file that preserves my approved resume. | Provide **Validate PDF** and **Validate DOCX** with an optional **Validate Both** action. Start work only for the requested formats. Generate from the exact synced revision and validate each format deterministically on the server with zero LLM calls. Pass the multilingual fixtures for both formats. Reuse eligible validated artifacts when relevant inputs and validation versions match. Deduplicate repeated requests for the same format and inputs. Final review shows the selected resume, filename, and each format’s status, ATS assessment, and findings. Only a current passing format is downloadable. Explain a format-specific failure and its correction while leaving the other current passing format available. Resume edits invalidate both prior results, and relevant configuration changes invalidate the affected results. The backend rechecks authorization, input and validation versions, and artifact integrity before handing off the exact validated bytes. |
| P0-09 · Cloud sync, history and recovery | As a candidate, I can switch devices, recover work, and control my data. | Sync account-owned drafts, saved versions, and facts. Exercise offline edits, conflicts, restore, migration, and a versioned portable backup. Enforce configurable ZIP limits and show a restore preview, progress, and actionable errors. A durably accepted restore continues in the background with cross-device status, a final outcome in the Draft Library, and optional email. Retry safely, preserve existing records on failure, and commit restored work atomically. Cancel restore processing on an accepted account deletion request. Verify signed-in read-only recovery, backup, and deletion following expiry. New document exports require active entitlement. |
| P0-10 · Privacy and support | As a customer, I can see what leaves my device and resolve a problem. | Provide just-in-time AI disclosure and a scoped privacy screen with local data controls, account export/erasure request, provider notices and support. Suppress resume text and posting text from analytics, logs and crash reports. Support uses trace codes and explicit, reviewed attachments only. |
| P0-11 · Operations and release controls | As an operator, I can diagnose purchase and AI issues and roll back a bad configuration. | Version catalog and AI policy. Admin-only publication validates implemented capabilities, has audit history and rollback. Independent AI and market flags, signed webhook intake, transaction reconciliation, spend limits, redacted tracing and alert routing are exercised in staging. |
| P0-12 · Independently validated ATS scoring and findings | As a paying candidate, I can understand each deduction and act on findings. | Recalculate applicable scores as the resume changes and explain each deduction with corrective guidance. Show export blockers first. From every actionable finding with a reliable target, open and focus the affected field, bullet, section, formatting control, or preview page. When no exact target exists, give a concrete next step. Let the candidate request contextual AI help, preview and approve suggested changes, and return to the report. Freeze the paid rubric and use two qualified independent reviewers on the locked 60-case set. Require at least 90% ranking agreement on cases with a clear reviewer consensus and withhold the overall document score and any other affected score from test exports that lose an essential field. |
| P0-13 · GitHub project analysis | As a candidate, I can start a resume from relevant projects or add them to a draft. | Analyze selected public repositories under bounded, read-only access. Inspect available documentation, dependencies, relevant source files, architecture, features, and attributable contribution history. Show sources and distinguish project capabilities from personal work. Ask focused questions when the candidate’s contribution is unclear. Preview a **Projects** entry with supported technologies, features, personal contributions, and available links. Require separate confirmation for new facts and approval of the entry. Save only confirmed facts to the shared career facts repository for later assistant use. Verify that imports leave other sections intact and never infer professional experience, assign team work to the candidate, or invent achievements or metrics. Verify data permissions, untrusted input handling, privacy, reliability, and costs. |
| P0-14 · Launch readiness | As a release owner, I can approve a sustainable V1.0 offer. | Verify applicable functional, security, privacy, reliability, and financial checks for all V1.0 features. Require passing [public checker validation](#public-checker-validation) and paid ATS validation. Pass the 75% contribution-margin gate at full included quota, approve the exact catalog and deployment, and record approval before checkout opens. |

### Public checker validation

Before independent validation, freeze and version the technical readability and basic resume quality rubrics, each out of 100. Freeze the scoring rules, individual check weights, deduction thresholds, and final overall weighting. Tune using a development set and evaluate the frozen version on a separate, locked set of at least 60 original PDFs spanning career stages, industries, languages, and layouts. Include paired clean and defective examples that isolate technical or content-quality problems, technically readable resumes with weak content, and professionally written resumes with technical defects.

Two qualified reviewers independent of engine development each assess the locked dataset before seeing engine scores or the other reviewer’s assessment. Evaluate both dimensions, overall rankings, deduction accuracy, consistency, and unfair penalties.

- Require at least 90% engine ranking agreement on clear overall comparisons where both reviewers agree. Record how many comparisons qualify and how many the engine agrees with.
- Require zero reproducible deductions that both independent reviewers confirm are unfair. The ranking threshold and the zero-unfair-deductions criterion are separate mandatory gates.
- Issue no overall numerical score when essential document content cannot be assessed reliably. Withhold each affected dimension score and show the reason.
- Verify that identical PDFs assessed by the same engine version produce identical results.

Require a passing independent assessment before publishing public scores and before the V1.0 paid launch. If validation fails, refine the engine, freeze the new version, and repeat independent validation on a fresh locked dataset. Keep the acceptance criteria fixed.

#### Fairness and deductions

Assess the document using measured evidence and rules applicable to the resume. Verify that the public rubrics treat career stage, resume language, legitimate formatting choices, and nontraditional career paths fairly. Treat missing optional sections as inapplicable when appropriate, including professional experience for a candidate entering the workforce. Base every deduction on a measurable and defensible finding. Assess qualifications and achievements only as evidenced in the document. Count each underlying defect once across overlapping checks and score dimensions.

For every reviewer-confirmed unfair deduction, record the PDF, engine and rubric version, triggering rule, measured effect, and the reviewers’ rationale. Reproduce the deduction, correct the rule, and cover the original case with a regression test. Freeze the corrected rubric before running a new independent assessment on a fresh locked dataset.

#### Scoring language coverage

English is the V1.0 target for ATS scoring and AI resume writing. Publish the configurable, versioned coverage for technical readability and independently validated writing rubrics. [Approved language decision](docs/specs/v1.0/RS-007.md#approved-decisions-and-open-work) · [AI writing policy](docs/specs/v1.0/RS-015.md) Use deterministic language detection in the browser where the result is reliable. Apply the rubrics directly to the original document text in its original languages.

Offer a technical readability score only where validated document-reading support and reliable assessment apply. Offer the basic resume quality score only where essential content can be assessed reliably and independently validated writing rubrics cover all substantive sections. The overall score requires both dimension scores. When language coverage prevents assessment, show an unavailable result and explain why. Reserve numerical scores, including zero, for valid rubric results. Apply deductions to measurable, applicable defects.

Publish new scoring coverage after independent validation of the applicable rubric. Maintain editing and PDF/DOCX export eligibility through the supported document-language and artifact validation requirements. Scoring-language availability is separate from the ability to edit and export a document.

##### Mixed-language resumes

Detect languages at the section and content-block levels. Check every substantive section for content in an unvalidated writing language, including a block whose language differs from the surrounding section. Exempt proper names, company names, technical terms, certifications, and incidental foreign-language phrases from this coverage restriction.

If a substantive section contains unsupported language or the detector cannot identify its language reliably, identify the affected section or content block and explain the limitation. Show **Unavailable** for basic resume quality and the overall assessment. Calculate these scores only when coverage extends to the full substantive resume. Keep technical readability visible when validated reading support and reliable assessment apply. Treat unsupported language as a coverage limitation with zero deduction. Supported editing and export remain available through their normal checks.

Make the definition of substantive content and the language-detection confidence thresholds configurable and versioned. Freeze those settings for independent validation and require passing tests and independent validation before enabling the scoring configuration for release.

### Subsequent product versions

Requirement IDs identify backlog entries. Release order and version numbers remain open.

| ID and feature | User story | Acceptance criteria |
| --- | --- | --- |
| P1-01 · One-action application pack | As a candidate, I want a tailored resume, cover letter and interview brief for one posting. | Supported posting link or paste resolves to editable job text with provenance. One action prepares a role copy, draft letter and text prep keyed to the same evidence, job and revision. Source unavailability falls back to paste. Candidate reviews each document and chooses exports. |
| P1-02 · Enhanced evidence tools | As a repeat applicant, I can understand how evidence is used across applications. | Extend the V1.0 confirmed fact library with richer search, navigation, and comparison where feedback supports them. |
| P1-03 · Application tracking and submitted versions | As a candidate, I can organize active roles and identify what I sent. | Add or move records among saved, applied, interview, offer, rejected and withdrawn. Capture date, company, posting link, notes and user-confirmed sent revision per application. Use the exact approved snapshot for prep. Manual export/import of tracking data works. |
| P1-04 · DOCX checks and locale presets | As an international applicant, I can use a suitable format. | Add second-parser disagreement hints where justified, an independently designed multi-page layout, region policy for US/India English, and date/paper-size previews. Preserve dates and claims across format changes. Verify Word and LibreOffice fixtures. |
| P1-05 · Text interview practice and skill-gap explainer | As a candidate, I can rehearse claims from the version I sent and decide how to close gaps. | Generates role-specific questions with evidence cues. Accepts typed answers. Feedback cites the rubric and user content. Separates screening requirements from suggested learning tasks, including editable milestones. |
| P1-06 · Repeat-use pricing experiment | As a repeat user, I can choose access with terms I understand. | A test cohort sees one eligible alternate offer per experiment, clear total and renewal state, accessible cancellation if recurring, and unchanged ownership and recovery of past work. Report realized contribution by channel. |
| P1-07 · Role-specific diagnostics and recruiter review | As a candidate, I can see whether the most relevant material is easy to find. | Candidate starts a short visual skim simulation and switches to exact extracted-text view. A heuristic marks position, section and density factors and labels uncertainty. Result is usable by keyboard and screen reader. |
| P1-08 · Original content and acquisition | As a visitor, I can try examples and targeted tools for my role. | Launch small reviewed content clusters and link directly to demo or local checker. Compare qualified completions and conversion by cluster. Unreviewed generated pages stay out of the sitemap. |
| P1-09 · Live job discovery | As a candidate, I can find relevant live jobs. | Verify production access and commercial rights for at least two independent upstream sources and exercise freshness, attribution, removals, matching, and costs. |
| P1-10 · Recruiter outreach | As a candidate, I can prepare a message to an authorized recruiting contact. | Verify contact provenance and communication purpose. Require approval of the recipient and draft, and let the candidate send from their own mail app. |
| P1-11 · Institutional sponsorship | As an institution, I can sponsor candidates without access to their private work. | Verify purchasing and inventory, recipient-bound redemption, tenant isolation, role controls, refunds, and full-quota economics. |
| P1-12 · Direct Auto Apply | As a candidate, I can submit an exact approved application through an authorized integration. | Verify integration authorization, explicit approval, current posting status, submission receipts, duplicate prevention, and reconciliation. |

### Further opportunities with separate release criteria

| ID and feature | User story | Acceptance criteria |
| --- | --- | --- |
| P2-01 · Permissioned sharing | As a candidate, I can choose to share specific artifacts. | Require explicit permission, scoped and revocable access, an expiry, an audit record, and tested deletion. |
| P2-02 · ATS demonstrations by vendor profile | As a candidate, I can see documented format and field pitfalls across systems. | Profiles for Workday, Greenhouse, Lever, Taleo and iCIMS show independently extracted fields and public limit/configuration provenance. Label simulation and unknowns. Any claim of real vendor behavior needs authorized fixture tests and scope metadata. |
| P2-03 · Browser capture and mail integration | As a candidate, I can add a posting and optionally log application updates. | User gesture captures current posting in a narrow extension permission scope. Preview and redact. Optional approved email integration uses least privilege, preview/import confirmation, disconnect and purge. |
| P2-04 · Voice practice | As a candidate, I can rehearse aloud and choose what is stored. | Show consent and text mode first, record only during an active session, allow local or short-lived transcript review and delete recordings on schedule. Evaluate across accents and assistive contexts before scored feedback. |
| P2-05 · Portfolio and LinkedIn materials | As a candidate, I can publish selected evidence or copy profile text. | All public fields are opt-in, reviewed, independently generated from approved facts, previewed and revocable. Import only user-provided or authorized data. |
| P2-06 · Regional and multilingual packs | As an international candidate, I can generate a locale-appropriate version with traceable translations. | Versioned US, India, EU-country and Gulf-country policies, locale QA, right-to-left where supported, bilingual fact continuity and control over local conventions such as photos. |
| P2-07 · Outcome experiments and planning tools | As a candidate, I can reflect on results, plan learning, network and negotiate. | Record explicit variant, role, channel and date with consent. Expose sample size and uncertainty. Cite dated salary data, distinguish gross/base/total values and offer reviewed scripts. Nudges are optional and reversible. |
| P2-08 · Teams and white label | As an institution, I can provide scoped coaching for a cohort. | Candidate-invited access, owner/coach/candidate roles, auditable permissions, tenant isolation tests, revocation, branded settings and agreement-backed data handling. Export institution metrics in aggregate by default. |
| P2-09 · Public API and integrations | As an integrator, I can automate permitted imports and exports. | Scoped API credentials, signed webhooks, idempotency, per-tenant authorization, contract versioning and explicit Drive/Notion consent and revoke. Preview all writes affecting a candidate record. |

## 4. Flows and screen specifications

| Screen | Wireframe content and actions | Error, empty and access states |
| --- | --- | --- |
| Landing and checker | Header with Demo, File Checker, Pricing and Sign in. Hero contains the single promise and two CTAs. Sample uses a left role requirement, center factual source, right output diff. Checker offers file input and visible local processing status, separately labeled technical readability, basic resume quality, and overall ATS assessment scores out of 100, extracted text, basic problem flags, and **Edit this resume**. Link to published scoring language coverage. Identify the scores as Resume Studio’s job-independent assessments and keep employer ATS ratings and hiring predictions outside the presentation. | No-file, unsupported, corrupted, image-only and pass-with-warning states. Explain unavailable scores and identify substantive sections or blocks outside validated writing coverage. Display independently supportable scores. Tool usable without registration. Synthetic demo data resets separately from candidate storage. |
| Pricing and checkout return | One paid card with total, supported currency, 30-day period, review limit, no scheduled renewal, after-expiry behavior, and visible refund policy. Sign-in continues to checkout. Return page shows Pending, Active, Failed or Timed out and a retry/receipt route. A verified active pass continues a checker-originated journey to import review. | Delayed payment uses bounded polling and a later refresh/status path. Browser return neither grants nor extends access. An unavailable market gets a message and demo instead of checkout. |
| Draft library | List account-owned base resumes and role copies. Offer blank creation, resume import, GitHub project import, and Restore backup. Show pending sync and conflicts. Expired users enter read-only recovery with options to buy a new pass, back up data or delete. | First sign-in can import an eligible prototype backup. On another device, retrieve the latest synced revision. |
| Import review | Stepper for file, verify and save. Split view with original text or source page on one side and candidate fields on the other. Show available checker findings for the source PDF. Uncertain entries get badges with text, clickable source and edit/confirm actions. | If the original PDF is unavailable, prompt the candidate to select it again. Import failures offer retry or the applicable paste/blank fallback under the same active pass. Unknown fields stay in an “unmapped text” region. Missing metrics can be left blank. Safe cancellation leaves prior work intact. Mobile presents the two regions sequentially with a sticky step heading. |
| Editor | Left section list with reorder and add controls, center field forms and inline feedback, right preview. Breadcrumb shows base or role copy. The header shows revision status, history and Preview/export. | A missing section can be added without changing custom order. Invalid date or length message attaches to field. Conflicting tab revisions pause writes and offer a copy or reload. |
| Target and evidence | Paste panel plus optional metadata. Requirement list shows priority, exact source span and evidence status. Selecting a row opens local fact excerpt, role and date. Add fact or leave gap. | Invalid or boilerplate-heavy input is editable and explainable. A weak alias is marked for confirmation. A posting change creates a new posting revision and preserves previous approved artifacts. |
| AI review | Offer individual actions and a conversational assistant inside the editor. Show scope and disclosure, then proposals with a diff, fact references, applicable requirements, and Accept/Reject. Drafting questions have editable answers and their own Confirm action. Explain ATS findings using the current assessment. Make approved edits reversible. | Unsupported or stale changes cannot apply. Cancellation and rate/usage limits leave the working revision usable. Hosted generation requires an explicit action or submitted message. |
| Paid findings report | Show current document scores and reasons for deductions. With a selected posting, show the job match score out of 100 separately with its evidence breakdown. List export blockers first, then other findings. Actionable findings with reliable targets move keyboard focus to the affected field, bullet, section, formatting control, or preview page. Offer contextual AI assistance and let candidates return to the report. | A finding without an exact target shows its next step. The report updates as the resume changes. Explain when an affected score is unavailable. AI edits follow the same preview, separate fact confirmation where needed, and approval rules. |
| Export review | Show the selected resume and an editable download filename with separate PDF and DOCX results. Offer **Validate PDF**, **Validate DOCX**, and optionally **Validate Both**. Each format has a validation status, its own ATS assessment and detected issues, artifact ID/revision when available, and a download action when eligible. Keep the visual PDF preview and tabs for Extracted text, Checks and Format, and the DOCX structural preview. | Unrequested formats stay **Pending** when they have no prior result. Show format-specific failure explanations and next steps. Withhold affected ATS scores when essential content cannot be assessed. A stale result shows **Revalidation Required** and awaits a fresh request. Downloads deliver the inspected bytes for the current revision and configuration. |
| Portable backup restore | Show supported ZIP limits, measured typical restore times, and a preview. At confirmation show **Email me when this restore finishes** unchecked by default. In the Draft Library, show **Queued**, **Restoring**, **Completed**, or **Failed**, with progress and a summary of successfully restored records, across authenticated devices. | Explain an exceeded limit, corrupted archive, unsupported schema, rejected file, interrupted upload, or terminal failure and offer a safe next step or retry where applicable. A reopened restore shows the existing job and final outcome regardless of email preference. Preserve existing records if a restore fails. |
| Settings, history and support | History timeline supports restoration and comparison. The privacy panel handles account access, download, deletion and local state. Billing lists receipts, and the support form includes redacted status diagnostics. | Deletion requires reauthentication and confirmation, shows legal retention exceptions and covers replicas with expiry. Browser-local deletion clears accessible tabs and explains separate backups and downloads. |

**Export status meanings**

| Status | Meaning |
| --- | --- |
| Pending | This format has yet to be requested and has no validation result. |
| Validating | The requested work is queued or running for this format. |
| Passed | The exact file passed its required checks for the current resume revision. Download is available subject to the final authorization and integrity checks. |
| Failed | Generation or a required validation check failed. Show the issue and the next action for this format. |
| Revalidation Required | A resume edit or relevant configuration change made this format’s previous validation stale. Request validation of the updated file before download. |

**Download filename.** Suggest a professional name such as `FirstName_LastName_Resume.pdf` and let the candidate edit it before download. Preserve the extension for the validated format. Sanitize the name on the server to remove invalid characters and prevent unsafe paths. Use a safe default when the edited name is unusable. Apply the name at delivery and keep the validated file, integrity hash, and ATS assessment intact. A filename-only change requires zero export credits, generation, revalidation, or AI processing. Apply the existing backend authorization and validity checks before serving the file. Revalidation applies to changes affecting the document itself or its validation requirements.

**Happy path.** Demo or check → sign in → purchase → access confirmed → create/import and confirm → attach posting and create copy → confirm evidence → review bounded AI proposals → inspect PDF/DOCX → hand off exact file → return for another posting. An expired user can enter read-only recovery and download a portable personal data backup. With an unavailable model, deterministic targeting, editing and export work within entitlement. With an unavailable payment provider, the demo/checker and owner recovery remain reachable.

**Information architecture.** Public `/`, `/demo`, `/tools/file-check`, `/pricing`, `/examples/:role`, `/privacy`, `/terms`, `/help`. Signed in `/app`, `/app/resumes/:id`, `/app/resumes/:id/target`, `/app/resumes/:id/review`, `/app/resumes/:id/export`, and `/app/settings/{account,billing,privacy}`. Checkout return is a separate signed-in status route. A subsequent application version adds `/app/applications`, `/app/applications/:id/prep` and user-approved cover-letter artifacts. No sitemap or index on private routes.

**Later onboarding.** Revisit a separate **Start with chat** path using candidate completion rates, AI usage, and customer feedback from the editor-first release.

## 5. Non-functional requirements

Verify the proposed service targets in this table in staging and instrument them in production. The agreed V1.0 disaster recovery targets follow.

| Area | Target and verification |
| --- | --- |
| Performance | Marketing p75 LCP ≤2.5 s and INP ≤200 ms where measured. First editor action available ≤3 s p75 on representative mid-range mobile and realistic network. Feedback to edit ≤100 ms p95. Local text import ≤4 s p95 for files ≤5 MB and ≤15 pages on the pilot fixture device. First exact artifact preview/export ≤5 s p95 for typical documents up to three pages after assets load. AI review ≤15 s p95 on primary model, hard cutoff 25 s with retry guidance. |
| Availability and failure isolation | Target 99.9% monthly availability for hosted auth and entitlement. Keep eligible offline edits in the browser cache for reconciliation. New final exports require online validation and current entitlement. Alert on payment, config, AI budget, and database degradation. |
| Security and isolation | Validate session, issuer, intended app origin and authorized party, recheck identity and entitlement per hosted action. Enforce least privilege, defense-in-depth rate/cost limits, CSP, CSRF protection where cookie-authenticated, strict file and input budgets, checked external links, secure headers and no third-party scripts on content screens except approved minimum dependencies. Threat-model tenant bypass, shared devices and local storage XSS, malicious files, replay, prompt injection and later URL retrieval. Dependencies pinned with patch plan and secrets outside frontend builds. |
| Privacy | Store candidate work under the candidate’s account. External AI receives only authorized scoped content. Exclude private content and credentials from telemetry by default. Separate required operational data from consented analytics. |
| Scale and recovery | Load-test representative editor sessions, cloud writes, exports, and AI bursts with queues and account limits. Exercise provider timeouts and rollback. See the [disaster recovery targets](#disaster-recovery-targets) for restoration requirements. |
| Accessibility | WCAG 2.2 AA target. Keyboard-only editing/reorder, labels and error focus, meaningful zoom/reflow, sufficiently large targets, non-color-only status, accessible diff and announcements, transcript/text alternatives. Test axe plus manual NVDA/VoiceOver and keyboard across import/review/export. A browser-generated PDF text layer alone is insufficient for a PDF/UA claim. [WCAG 2.2](https://www.w3.org/TR/WCAG22/) |
| Internationalization | Start en-US with en-IN formatting and A4/Letter option. Externalize messages, use BCP 47 tags and locale-aware date/number/currency display. Store date precision independently of renderer and prices in minor units with currency. Test accented and non-Latin names and links. Add fonts by need, RTL and full locale packs after review. |
| Compatibility and portability | Modern Chrome, Edge, Firefox and Safari, desktop and tested mobile variants. Provide keyboard equivalents for drag/drop and support storage-disabled messaging. Validate old document and backup schema versions, corrupted archives, concurrent tabs and paid-expiry transitions. |

### Disaster recovery targets

| Scope | V1.0 recovery target |
| --- | --- |
| Hosted service and records | Baseline recovery point objective (RPO) of at most 24 hours of data loss and recovery time objective (RTO) of at most four hours to restore service safely. |
| Critical candidate records | RPO of at most one hour, including for resume drafts, version history, and confirmed facts. |
| Payments and paid entitlements | Target near-zero permanent data loss using durable transaction records and reconciliation with the originating payment provider. Preserve correct payment and grant state through recovery. |

Use automated backups, point-in-time recovery where supported, account-scoped local draft recovery, and backup integrity verification. Test restoration regularly. Before reopening a restored system, verify account isolation, reapply previously completed deletion requests, and reconcile payments and entitlements without duplicate charges or incorrect grants. Demonstrate the targets in actual restoration tests before paid launch and record the evidence for release approval.

### Portable backup restoration

Use prelaunch tests with small, medium, and large candidate ZIP archives to establish configurable caps for compressed bytes, expanded bytes, file count, and individual attachments. Test backups with multiple resumes, version histories, confirmed facts, and attachments. Measure restore time, memory use, server workload, and operational cost across supported sizes. Publish the supported limits and measured typical restore times as estimates.

Enforce the configured limits in the backend during validation and extraction. Test corrupted archives, unsupported schema versions, malicious files, archive expansion protection, concurrent restores, and interrupted operations. Show a preview before confirmation, progress during restore, and a clear result or actionable error. Failed restores leave existing candidate records intact. Require successful functional and security restore tests before paid launch.

After the complete upload passes preliminary checks and the server durably accepts the candidate’s confirmation, run the restore in an Inngest background job. Store the job ID, status, progress, and result in Neon PostgreSQL. The account owner can reconnect from any authenticated device and view the same job. Idempotent confirmation and execution prevent duplicate copies. Retry recoverable failures automatically within configured limits. Commit restored data atomically and stop processing when the system accepts an account deletion request. Allow safe upload or confirmation retries when a disconnection occurs before acceptance. Verify these paths in prelaunch tests.

Show the current state and final outcome in the Draft Library for every accepted restore. Send one transactional email through Brevo on completion or terminal failure only when the candidate opted in for that restore. Limit the email to the generic outcome and a link to sign in. Deduplicate notifications across background retries. Record email delivery separately so an email failure leaves the restore result and restored records intact. Verify the default, opt-in, duplicate prevention, privacy, and email failure paths before paid launch.

## 6. Information model

The backend is authoritative for candidate work, access, and commerce. The browser maintains an account-scoped cache with pending offline edits. Each immutable revision carries a schema version and canonical digest.

| Aggregate | Entities and relationships |
| --- | --- |
| Identity and organization | `account` keyed by internal ID. `auth_identity` maps provider issuer and subject. Future `workspace` + `membership` give scoped owner/member/coach access. |
| Commerce and control | `catalog_version` has `catalog_price` entries by provider, market and currency. A `checkout` pins a price and `payment` records settlement. A `webhook_event` deduplicates provider delivery. An `access_grant` records a revocable period. `settings_version` controls AI and markets. |
| Usage and privacy | `ai_review` carries account, grant, idempotency, version, state and aggregate usage. An `ai_attempt` tracks retries and token cost without content. `privacy_request` and `consent_event` record purpose, status and version. An `outbox_event` drives durable operational events. |
| Candidate documents and evidence | Each candidate owns resumes and revision histories, posting revisions, confirmed fact versions, claim dependencies, and evidence-linked proposals. Applications and candidate-confirmed submission records are later-version entities. |
| Validated exports | Bind a privately stored artifact and its successful validation to the account, exact revision and fact versions, format, render settings, renderer, template and validation versions, and artifact digest. Recheck authorization and freshness at download. |

```mermaid
erDiagram
  ACCOUNT ||--o{ AUTH_IDENTITY : authenticates
  ACCOUNT ||--o{ CHECKOUT : starts
  CATALOG_VERSION ||--o{ CATALOG_PRICE : publishes
  CATALOG_PRICE ||--o{ CHECKOUT : locks
  CHECKOUT ||--o| PAYMENT : settles
  PAYMENT ||--o| ACCESS_GRANT : funds
  PAYMENT o|--o{ WEBHOOK_EVENT : updates
  ACCESS_GRANT ||--o{ AI_REVIEW : authorizes
  AI_REVIEW ||--o{ AI_ATTEMPT : meters
  ACCOUNT ||--o{ PRIVACY_REQUEST : initiates
  ACCOUNT ||--o{ CONSENT_EVENT : records
  ACCOUNT ||--o{ RESUME : owns
  RESUME ||--o{ REVISION : has
  REVISION o|--o{ REVISION : precedes
  POSTING_REVISION ||--o{ REQUIREMENT : contains
  REVISION ||--o{ EVIDENCE_FACT : scopes
  REVISION ||--o{ PROPOSAL : receives
  PROPOSAL ||--o{ CLAIM_SUPPORT : records
  EVIDENCE_FACT ||--o{ CLAIM_SUPPORT : supports
  REQUIREMENT o|--o{ CLAIM_SUPPORT : motivates
  REVISION ||--o{ ARTIFACT_MANIFEST : renders
  POSTING_REVISION ||--o{ APPLICATION : tracks
  REVISION o|--o{ APPLICATION : records_sent_version
```

The application edges are for later versions. Validate history restored from older schemas and stage the migration before writing it.

## 7. System architecture and stack

```mermaid
flowchart LR
  U[Candidate browser] --> M[Astro marketing and local checker]
  U --> W[Vite and React editor]
  W <--> I[(Account-scoped IndexedDB)]
  W --> D[Worker import and provisional preview]
  S --> E[Validated final PDF and DOCX delivery]
  W --> A[Clerk identity]
  W -->|Session and bounded request| G[Same-origin Cloudflare gateway]
  G --> S[Fastify on Render]
  S <--> P[(Neon Postgres)]
  S -->|Create checkout| B[Approved payment provider]
  B -->|Signed events| S
  S -->|Operational outbox| Q[Inngest reconciliation and tasks]
  Q --> P
  S --> X[AiService and Mastra workflow]
  X -->|Redacted selected facts| L[Approved model API]
  S --> O[Redacted Pino, Sentry and metrics]
  X --> O
  S --> R[(Private validated artifacts)]
```

| Layer | Proposed choice and reason |
| --- | --- |
| Public and editor | Astro on Cloudflare for public articles/tool entry and Vite/React/TypeScript for the prototype-derived editor. Original design tokens and accessible primitives. Separate bundle for the local checker. Signed-in routing and React Query for hosted state only. [Astro Cloudflare adapter](https://docs.astro.build/en/guides/integrations-guide/cloudflare/) · [Prototype](README.md) |
| Backend and data | Fastify/Node LTS on Render with Zod and typed request contracts. Neon Postgres with Drizzle migrations and pooling. Use unique constraints, row locks, an outbox and retry-safe handlers for access and metering. Keep release region and DB near each other. [Fastify](https://fastify.dev/docs/latest/) · [Render](https://render.com/docs/web-services) · [Neon](https://neon.com/docs) |
| Identity | Clerk initially for managed sessions and recovery. Map verified issuer/subject to stable internal account. Store role info in product data. Test locked, expired and removed sessions. [Clerk request verification](https://clerk.com/docs/reference/backend/authenticate-request) |
| Billing | Qualify Dodo Payments first under the [production payment rules](REZI-ARCHITECTURE.md#payment-provider-boundary). Verify the actual seller, checkout, refunds, and settlement before enabling any provider. Keep a provider-independent transaction ledger. |
| Queue and enforcement | Inngest for billing reconciliation, privacy jobs and operational retries through a transactional outbox. Request-time AI uses bounded foreground workflow. Postgres holds accounting and grant state. Use edge/request limits and a small managed Redis rate limiter only as traffic requires. [Inngest](https://www.inngest.com/docs) |
| Browser files and storage | Use IndexedDB as an account-scoped cache with pending edits. Use browser workers for bounded import and provisional preview. Generate and independently inspect final PDF and DOCX on the backend and deliver the exact validated artifact through an authenticated endpoint. |
| AI and operations | Typed `AiService` and a bounded Mastra workflow, with raw content trace capture disabled. Pino request metadata, Sentry with explicit scrub hooks, optional metadata-only Langfuse and opt-in product analytics. Establish CI release/prod separation, backups, synthetic health checks and spend dashboards. [Mastra](https://mastra.ai/docs) · [Langfuse](https://langfuse.com/docs) |

## 8. AI architecture and validation

1. **Build deterministic context.** Parse source locally and attach candidate-confirmed fields to stable IDs. Normalize exact/alias matches on supported terms. Low-confidence extraction stays in review. Rank candidate evidence by requirement and local relevance using stable IDs. Send only the bounded context each action or conversation turn requires, such as a selected role or project, approved fact excerpts, redacted posting spans, or existing ATS findings. Treat job and project content as untrusted data. The server controls the allowed resume tools. Disallow arbitrary URL fetching, file search, and freeform agent memory in resume review.
2. **Constrain generation and claims.** Prompt uses task policy, tone/length constraints, then distinct tagged input for requirements and candidate facts. Instruct the model to preserve actor, ability, responsibility, date/unit/metric and outcome, and to return a question when support is missing. The [proposal schema](REZI-ARCHITECTURE.md#resume-writing-and-tailoring) covers a target field or section, base revision, operation, proposed text, fact references, explanation, optional requirement and clarification. A validator decomposes altered claims, compares quantity/unit, role/employer, chronology, named technologies and scope against approved facts, denies mismatched IDs, and rejects unclear entailment. Use a conservative evaluator or constrained sentence composition for high-risk transformations. A model citation alone is insufficient evidence.
3. **Apply and audit.** Return only proposals that clear gates, plus explicitly labeled questions. Both editor entry points use the same proposal and approval rules. Render each diff locally, require candidate acceptance on the base revision and current fact versions, retain provenance in authoritative revision history, and support reversal. User-authored claims remain labeled as user-provided in-app. The product can establish that generated text is supported by candidate-confirmed inputs. Independent verification of user experience is outside this workflow.
4. **Model selection.** Benchmark OpenAI GPT-6.1 Terra as initial quality/default candidate and GPT-6 Luna for cost-sensitive classification or simple rewrites if the same eval gate passes. Pin a production-supported snapshot where available and log configured model/prompt/schema versions. Release candidate can degrade to local rules or explicit retry when a provider fails. Additional providers require compatible data terms, quality, latency and metering before enablement. Use Responses with structured output, `store: false`, no stateful tools, and check region/retention eligibility contractually. [Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) · [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) · [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data)
5. **Budget and caching.** Reserve budget atomically before provider calls. Use bounded review scope, one retry for transient error and capped output tokens. A canceled or timed-out request may still incur provider charges. Settle attempts separately from user-visible credit. Use per-account, browser session cache for validated, exact-input results up to ten minutes, keyed by document digest, normalized input and policy/model/schema/locale version. Never reuse across accounts or stale revisions. Avoid provider caching of personal content unless matched to approved retention. Apply reusable prefixes only where terms and policy permit. No persistent hosted prompt/response cache. On ambiguous network failure show a safe retry or a short-lived in-memory result when available with ownership check. Usage accounting is independent of retrieval.

| Evaluation | Dataset and launch gate |
| --- | --- |
| Claim integrity | ≥120 labeled synthetic or explicitly consented inputs across internships, career switches, technical CVs and adversarial examples. Include altered dates, number/unit jumps, teammate vs candidate responsibility, implied ownership, certifications and translation-like paraphrases. Require zero adjudicated unsupported material claims making it to an applicable patch. Measure false refusals as well. |
| Hiring relevance and editing quality | ≥60 held-out postings across three clusters. Two reviewers independently annotate a shared subset, adjudicate disagreements, and require ≥85% supported material rewrite usefulness on a blinded 1–5 rubric threshold ≥4. Compare against deterministic baseline and incumbent behavior where accessible. |
| Import and export | ≥40 synthetic PDF/DOCX cases, including text layer loss, malformed imports, dates, links, Unicode, one-page overflow and multi-page. Require all supported release fixtures to retain essential fields in expected order and all deliberately unreadable ones to surface diagnostics. |
| Resilience and abuse | Verify prompt injection, cross-account references, stale revision, low-confidence facts, malformed outputs, out-of-budget, repeat submission and provider timeouts. No provider output may trigger a tool, file write or network call on its own. |
| Ongoing eval operations | Run fixtures on model, rubric or prompt changes and compare per-segment slices. Add a consented qualitative pilot and monthly error review with examples removed or sanitized. Retrigger high-risk eval suite and restore prior approved policy on regression. |

**[ESTIMATE] Model cost per resume.** At Terra's published standard $1/M input and $5/M output, a review using 1,800 input and 350 total billable output tokens costs $0.00355 per attempt. Three reviews per targeted resume × 1.15 attempts yields approximately $0.0123. A heavier case at 6 reviews × 1.25 attempts × 3,500 input and 900 output tokens costs $0.060. Slotting in Luna at $0.10/M and $0.50/M would reduce the same token bill for an eligible task. Quality and actual token mix require measurement. These inference scenarios exclude regional premiums, hosting, support and payments. Final rendering and validation have separate infrastructure costs. Size pack prompts and usage caps based on actual spend including billed reasoning tokens. [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)

## 9. Monetization and regional rails

All prices below are **[PROPOSALS]** except cited provider tariffs. USD/INR prices are market experiments rather than converted equivalents.

| Package | Proposed value and limits |
| --- | --- |
| Public demo and free ATS checker | Acquisition tools available without an account or card. Visitors can try a synthetic full-flow demo or check a PDF locally within CPU and file-size limits. The checker shows the two dimension scores and the overall ATS assessment when supportable, with basic problem identification. It keeps the original file and results for the browser session only. |
| Candidate pass · V1.0 | One-time 30-day pass with no automatic renewal. An active pass unlocks resume creation and editing, job-specific matching, advanced semantic analysis, live scoring, detailed corrective guidance, interactive finding navigation, AI-assisted fixes, cloud saving and sync, and new document exports. Publish only approved prices, enabled modes, and quotas. The $19 and ₹799 amounts are pricing hypotheses. Existing drafts, saved versions, and confirmed facts remain available in signed-in read-only recovery under the retention policy. |
| Candidate monthly or 90-day · Later hypothesis | $19/month or $49/90-day pass tested separately. Monthly offer has clear renewal/cancellation and terms. Validate 60-day realized contribution and repeat demand before adoption. |
| Coach/education · P2 hypothesis | Small paid 90-day pilot priced per active seat or cohort, with proposed $5–$9 per active candidate/month plus a contractual minimum. Quote a separately scoped renewal, role access and support after feedback. |

**Access and billing policy.** The synthetic demo and free ATS checker let visitors evaluate the product before purchase. Use transparent access dates and a plainly published proposed 14-day first-pass refund policy subject to provider terms and mandatory consumer rights. Support confirmed refund/dispute revocation of the relevant grant and keep existing account-owned work available under the read-only recovery policy. Issue receipts, handle taxes honestly, and make refund and purchase support available from billing. For future renewals show clear consent, total, cadence, cancel path and renewal notices where applicable. Confirm purchase behavior in the provider environment before advertising a regional offer.

| Provider option | Global and India considerations |
| --- | --- |
| Paddle · Backup candidate | Merchant-of-record model and pricing terms of 5% + $0.50 standard checkout. Docs list INR UPI with one-time and subscription support, deferred capture and fixed e-mandate constraints. Verify KYB, seller entity and settlement banking, receipts, buyer tax treatment, UPI, actual currency and amount webhook shape, refunds, payout evidence and eligibility for each launch market. [Paddle terms](https://www.paddle.com/legal/terms-10-2026) · [Supported countries](https://www.paddle.com/help/start/intro-to-paddle/which-countries-are-supported-by-paddle) · [UPI](https://developer.paddle.com/concepts/payment-methods/upi/) |
| Razorpay · India-focused option | Hosted gateway with domestic local methods and separate international approval pathways. Verify INR settlement and live UPI for one-time pass, plus merchant GST, invoicing, tax, dispute and foreign-remittance responsibilities. Configure mandates only if later selling recurring. [Standard checkout](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard) · [Pricing](https://razorpay.com/pricing/) · [International requirements](https://razorpay.com/learn/breaking-down-the-requirements-for-accepting-international-payments-through-razorpay/) |
| Stripe · eligible-entity option | Processor plus Billing/Tax for a merchant-managed global setup. India onboarding is invite-only per Stripe and recurring/international flows have local constraints. Merchant owns applicable tax registration and remittance and needs a tested payout route. [Stripe India FAQ](https://support.stripe.com/questions/india-faq?locale=en-GB) · [Stripe Tax](https://stripe.com/tax) |
| Dodo Payments · Initial provider | Use Dodo as Merchant of Record and qualify an eligible founder as supplier and payout recipient under [RS-005](docs/specs/v1.0/RS-005.md). Verify live purchases, refunds and settlement before checkout. [Payment research](research/payment-provider-verification.md) |

**[ESTIMATE] Unit contribution.** A $19 Paddle pass incurs $1.45 at standard pre-tax USD fee. Baseline assumes 20 reviews × 1.15 attempts × $0.00355 = $0.082, $0.75 variable infrastructure, and $0.75 support. This gives about $15.97 per purchase (84%). A higher-usage case has 80 reviews × 1.25 attempts × $0.00355 = $0.355, $1.50 infrastructure and $3 support, yielding $12.70 (67%). Both figures exclude refunds, disputes, localized processing, FX, taxes, support staffing floor and acquisition. Target positive observed 60-day contribution after CAC before increasing paid acquisition. [Paddle standard fee](https://www.paddle.com/legal/terms-10-2026) · [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)

## 10. Go to market

| Motion | Plan | Measurement and stop condition |
| --- | --- | --- |
| Pilot discovery | Recruit 12–15 candidates and 2–3 advisers through existing professional, university and developer communities with moderator approval where needed. Test a real application task and compare against current method with consented or synthetic files. | Track first evidence confirmation, time to usable export, reasons for switching, role stage and paid conversion. Stop or revise claim UX when users regularly need manual cleanup or infer guarantees. |
| Programmatic SEO | Launch 12–20 reviewed pages across software interns, new graduates and junior data roles. Each has a distinct synthetic role scenario, an annotated evidence-to-bullet example, format preview, and direct tool CTA. Canonicals, internal linking, sitemap, index control and editorial ownership. | Search Console impressions and qualified completion per cluster, branded/nonbranded split, and purchase conversion. Expand only where scenario value and conversion are demonstrated. [Google Search Essentials](https://developers.google.com/search/docs/essentials) · [Scaled content policy](https://developers.google.com/search/docs/essentials/spam-policies) |
| Free lead magnets | Offer the free ATS checker and synthetic tailoring demo as public acquisition tools. Continue from the checker to import review after verified purchase. Add paste-only posting highlight and plain-text explorer if traffic and completion justify. Offer an optional opt-in follow-up after value. | Tool completion, return visits, opt-in, checkout start and confirmed purchase by entry point. Avoid funnel events that record content or fingerprint without consent. |
| Launch and referrals | Publish a factual demo, compare extraction outcomes on original synthetic fixtures, do founder-led workshops, and post where permitted on Product Hunt, developer forums and career newsletters. Delay paid spend until there is retention and margin evidence. | Attributed qualified visitors, cohort activation, paid CAC, refunds and share/referred activation. No outcome or ATS endorsement claims. |
| Partnerships | Offer office-hour sessions and a candidate-owned pilot with university advisers, bootcamps and coaches. Separate adult cohort consent from any institutional sharing, then test a paid cohort when access controls are ready. | Referred candidate activation, advisor time saved, data/contract needs and paid pilot conversion. |

## 11. Privacy, security and compliance requirements

Treat applicability as a launch-market decision with counsel and document the processing inventory, data owners, transfers and provider terms. Timing below is based on the public sources at the research snapshot.

| Area | Required product and operational behavior |
| --- | --- |
| GDPR and EU rollout | Assess territorial scope, purpose and lawful basis by flow, data categories, processor/controller roles and special-category handling. Use account and transaction data for service and legal duties as applicable, with separate optional analytics consent where required. Publish notices, support access/correction/portability/deletion/objection, act within applicable deadlines, and document processors, safeguards, transfers, incidents and DPIA assessment. Recognize GDPR breach notification under Art. 33 applies subject to the risk criteria and uses the 72-hour rule where feasible. Validate region, SCCs/transfer assessment when required, and supported rights before EU marketing. [GDPR official text](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng) |
| India DPDP | The Act and 2025 Rules have staged commencement. Most substantive provisions and the main Rules' notice/security/rights provisions are scheduled 18 months from Gazette publication, in May 2027. Build toward clear notices, valid grounds and consent withdrawal, grievance and erasure, safeguards, incident reporting, documented cross-border processing and applicable age/guardian verification before minors are admitted. Verify current effective obligations and interim Indian rules before purchase enablement. [India Code Act](https://www.indiacode.nic.in/indiacode/handle/123456789/22037?view_type=browse) · [Commencement notification](https://egazette.gov.in/WriteReadData/2025/267647.pdf) · [DPDP Rules](https://www.meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf) |
| CCPA/CPRA | Assess for-profit California applicability and other triggers. CPPA lists $26.625M adjusted gross-revenue threshold for 2025–26 and $28.48875M from 2027. Review volume and revenue-from-sale/share triggers separately. Design rights intake for know/delete/correct and applicable sensitive information limits, opt-out and GPC where required. Product policy excludes sale and cross-context advertising sharing and limits provider secondary use. [CPPA FAQs](https://cppa.ca.gov/faq) · [Adjusted thresholds](https://cppa.ca.gov/regulations/cpi_adjustment) |
| Age and eligibility | Configure and enforce market-specific eligibility. Enable younger candidates only where age, guardian permission, payment, provider, and privacy requirements have been implemented and verified. See the [production policy](PRODUCT-INTERVIEW.md#features-agreed-in-the-product-interview). |
| AI disclosure | At first interaction and each first-time task, identify AI assistance, provider/purpose, fields sent, candidate approval, data handling, error reporting and applicable retention. Assess EU AI Act Article 50 direct-interaction and generated-text marking/disclosure duties, including editing exceptions and documented applicability, before EU launch. Preserve candidate-facing metadata for provenance and avoid hidden text in resume content. [EU Commission Article 50 FAQ](https://digital-strategy.ec.europa.eu/en/faqs/transparency-obligations-under-article-50-ai-act) · [Article 50 text](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-50?full=1) |
| Intellectual property and data rights | Write original templates, content, styles and fixtures, clear trademark/domain use, license fonts and dependencies, attribute permitted code and audit third-party terms. User retains their document ownership and grants processing rights needed for service. Obtain authorization before capturing a third-party posting or profile. Avoid employer trademarks in compatibility claims beyond factual reference. |

| Data class | Proposed retention and deletion behavior |
| --- | --- |
| Hosted drafts, revisions, and exports | Scope hosted records and private artifacts to the candidate account. Use account-scoped local caches and clear them on applicable sign-out and deletion flows. Apply published recovery, deletion, backup and export retention policies. |
| AI payload and result | In-memory only within our gateway, plus approved short-lived local proposal cache. Retain hosted tokens, statuses, cost and opaque correlation references only for 90 days where feasible. OpenAI standard API data controls may retain abuse-monitoring records up to 30 days by default subject to policy/exception. Disclose approved settings and contract terms. Request compatible ZDR where required. [OpenAI platform controls](https://developers.openai.com/api/docs/guides/your-data) |
| Logs and analytics | Redacted operational event metadata for 30 days by default and opt-in event-level analytics for up to 90 days. Keep only aggregates beyond that. Support attachments are exceptional and expire within 30 days after closure unless required for security/legal handling. |
| Billing and privacy records | Keep minimum records needed for reconciliation, tax, disputes or compliance under local schedules. Delete or de-identify account-linked data when purposes expire or rights are exercised, with documented exceptions. Operational backup retention target ≤30 days, restricted and rotated. Restore jobs replay deletion requests. |
| Future sharing and voice | Require opt-in, scoped access, documented retention and purge, and approved provider terms before activation. |

## 12. Risks, roadmap and approval decisions

| Risk | Mitigation and trigger |
| --- | --- |
| Unsupported fact or semantic distortion lands in a resume | Claim-to-fact validation, user confirmation, narrow scope and blocked patch application. Any confirmed critical hallucination triggers a policy rollback and case review. |
| Parser/export silently loses content | Freeze render bytes. Independent extract, verify essential fields and preserve accessible text companion. Block failing release fixtures and disable affected format/template if corruption escapes. |
| V1.0 dependencies or provider onboarding slip | Start seller verification, GitHub due diligence, ATS reviewer scheduling, and export renderer qualification early. Use release evidence and estimate remaining work before committing to a date. |
| Confusing paywall or short search cycle | Demo before purchase, visible terms, clearly finite pass and recovery. Measure first-day completion, repeat purchase, refund triggers and after-expiry retention independent of aggregate signups. |
| Sync conflicts and shared-device privacy | Keep the hosted account authoritative. Test durable offline reconciliation, account isolation, shared-device cache behavior, backup recovery, and migration. |
| Unit costs exceed revenue from heavy accounts | Bound context, reviews and retry. Track actual cost per account/market and reset rates by published policy. Preserve manual editing and portability during AI limits. |
| Compliance or vendor settlement changes | Activate per market and provider, retain a provider-independent ledger and stop checkout when settlement issues are confirmed. Keep region data policy and incident playbook. |
| Competitor copies the feature UI | Focus on fixture-backed export reliability, accurate provenance, faster review and distribution through original role content and advisers. Use retention and switch tests rather than feature counts. |

| Milestone | Scope | Release decision |
| --- | --- | --- |
| V1.0 · First paid release | Production AI resume builder, verified individual sales, and all V1.0 requirements above. | Complete version-specific evidence, pass mandatory gates, and obtain release-owner approval before checkout. |
| Subsequent versions | Text mock interviews, live job discovery, recruiter outreach, institutional sponsorship, direct Auto Apply, and other validated follow-ups. | Assign release order based on paid users’ needs, revenue, costs, integration readiness, and support capacity. Pass the applicable gates before enabling or advertising each feature. |
| Further opportunities | Permissioned sharing, parser profiles, additional integrations, locale packs, voice, and outcome tracking. | Prioritize by evidenced demand, contribution and operational feasibility. |

<a id="open-questions"></a>

### Implementation approval and release validation

The product owner approved all 22 V1.0 specifications and closed product grilling on 16 December 2026. On 17 December 2026 the owner authorized application implementation once the final readiness audit passed. The audit cleared local implementation in dependency order. Checkout and release require separate approvals. [V1.0 approval record](V1.0.md#recorded-product-owner-decisions) · [Implementation readiness](docs/v1.0/IMPLEMENTATION-READINESS.md)

Before paid launch, qualify the actual seller and markets, verify provider and renderer readiness, set evidence-backed offer terms, measure archive and performance limits, pass English scoring and writing validation, and designate the authorized founder release owner and incident responders. Earlier price, policy and outcome hypotheses remain inputs for validation and pilot measurement. [Release checklist](v1feature.md#release-gates)
