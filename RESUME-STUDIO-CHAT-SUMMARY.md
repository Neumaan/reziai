# Resume Studio V1.0 · Detailed chat summary

**Through 15 December 2026**

The review recorded **17 decisions across topics 2–4**. It started from the existing Resume Studio handoff, resumed at Q6 on public scoring, and reached Q17 on mixed-language resumes. **Q18 is open** in topic 4 of 7. It asks whether a candidate can supply a language for public scoring when detection is inconclusive. [Current Q18 specification](docs/specs/v1.0/RS-007.md#approved-decisions-and-open-work)

The workspace contains a browser prototype and production specifications. This chat updated the specifications, workflows, and release criteria. Hosted features and prelaunch validation are still delivery work, and application implementation requires separate approval. [Prototype README](README.md) · [Production progress](RESUME-STUDIO-PROGRESS.md) · [PRD open questions](PRD.md#open-questions)

| Decisions | Topic | Outcome |
| --- | --- | --- |
| Q1–Q9 | [Candidate and operator journeys](#candidate-and-operator-journeys) | Defined public-to-paid handoff, editor AI and GitHub import, independent public scores, and validated PDF/DOCX delivery. |
| Q10–Q13 | [Production stack and data ownership](#production-stack-and-data-ownership) | Agreed disaster recovery targets, ZIP restore benchmarks, durable background restores, and per-restore email opt-in. |
| Q14–Q17 | [AI, ATS, and document quality](#ai-ats-and-document-quality) | Set the independent public validation protocol, unfair-deduction gate, and single- and mixed-language coverage rules. |
| Q18 | [Where to resume](#where-to-resume) | Decide whether public scoring accepts a candidate-supplied language when the detector is uncertain. |

## Starting point and review process

- The handoff identified the existing V1.0 checklist, PRD, progress update, workflows, architecture, and execution plan. The workspace copies of the three supplied documents matched the attachments at the start of the review.
- The standalone index sets the seven-topic review order. The sequence covers product scope and release settings, candidate and operator journeys, production stack and data ownership, AI and document quality, payments and later integrations, launch approval and rollout, then research and prototype. Use the uppercase `PRD.md` for current requirements. The lowercase `PRD-LEGACY.md` preserves the historical launch draft. [Spec review order](SPEC-INDEX-HISTORY.md#spec-review-order) · [Current PRD](PRD.md)
- The interview proceeds one feature decision at a time, with a recommendation and a concrete scenario. Agreed decisions go into the relevant requirements and workflows. Shared terminology goes into the glossary, and significant architectural decisions have an ADR. [Glossary](GLOSSARY.md) · [Shared editor AI decision](docs/adr/0002-share-ai-workflows-in-the-resume-editor.md)
- The product baseline is one responsive web app for desktop, tablet, and mobile, with a public synthetic demo, local PDF checker, and an individual one-time 30-day pass. The prototype demonstrates structured editing, local autosave and version recovery, PDF preview and extracted text, PDF and editable DOCX downloads, and starter job tailoring. V1.0 production scope includes verified accounts and payments, cloud sync, hosted AI, the public checker, and server-validated exports. [V1.0 launch scope](v1feature.md#launch-scope) · [Prototype README](README.md)

## Candidate and operator journeys

### 1. Free checker to paid editor

- Visitors can check a PDF locally without signing in. The checker and synthetic demo serve customer acquisition. Editing, AI optimization, cloud saving and sync, and new document exports require an active pass. Existing read-only recovery follows the published retention policy. [Monetization](PRD.md#9-monetization-and-regional-rails)
- **Edit this resume** starts the paid import journey. Checkout carries a generic instruction to continue to import. The original PDF, extracted text, available scores, and findings stay in the browser session. The backend verifies payment and activates the 30-day pass before opening import review. [Purchase workflow](workflows.md#1-sign-in-buy-access-and-open-the-editor)
- Import review automatically reuses the PDF and preserves available checker results. If the file is gone, the candidate is prompted to select it again. They verify and correct extracted fields before entering the editor. Missing files, failed extraction, reselection, and import retries use the same active pass without another payment. Paste and manual entry remain available as applicable. [Import workflow](workflows.md#2-start-blank-or-import-a-resume) · [Acceptance criteria P0-01 to P0-03](PRD.md#v10--first-paid-release)

### 2. Editor-first creation and the integrated AI assistant

- Candidates can start blank, import a text-based PDF or DOCX, paste resume text, or start from selected public GitHub projects. Every path leads to the same structured resume editor. [V1.0 launch scope](v1feature.md#launch-scope)
- Both individual AI actions and an integrated conversational assistant ship in the editor. The assistant can help build a draft conversationally, write or revise bullets, generate a summary, tailor a resume to a posting, explain existing ATS findings, make prompt-based edit proposals, and ask questions when facts are missing. [Editor AI workflow](REZI-ARCHITECTURE.md#resume-writing-and-tailoring)
- Both entry points share AI services, scoped tools, the resume schema, and the repository of confirmed facts. Candidates preview each proposed change and approve its wording. New or strengthened material claims require separate confirmation. The backend checks the current revision and facts before applying a change, and the editor supports reversal through undo or recovery. [AI proposal workflow](workflows.md#5-review-ai-proposals) · [ADR 0002](docs/adr/0002-share-ai-workflows-in-the-resume-editor.md)
- Separate **Start with chat** onboarding is deferred. Candidate completion rates, AI usage, and customer feedback from the editor-first release will inform whether to add it. [Subsequent versions](v1feature.md#subsequent-versions)

### 3. GitHub import proposes Projects entries

- Candidates can enter a public GitHub profile or repository URL and select relevant public repositories. Analysis is read-only and bounded by requests, files, bytes, time, and AI usage. It uses available documentation, dependencies, relevant source files, architecture, implemented features, and reliably attributable activity. Private or confidential projects can be entered manually. [GitHub import architecture](REZI-ARCHITECTURE.md#github-project-import)
- For team repositories, show evidence for what the repository does and what can be attributed to the candidate. Ask focused questions about what the candidate implemented or what outcome they can establish. Repository activity supports their confirmation. Employment, individual ownership of team work, achievements, and performance metrics require their own factual basis. [GitHub evidence workflow](workflows.md#analyze-a-github-project)
- The initial import proposes **Projects** entries only, with supported technologies, features, the candidate’s confirmed contribution, and available project links. The candidate confirms new facts separately and previews and approves the entry. The approved import leaves unrelated sections intact. [Acceptance criterion P0-13](PRD.md#v10--first-paid-release)
- Store confirmed facts with provenance in the shared career facts repository. The assistant can reuse them in separately requested summaries, skill suggestions, or job-specific tailoring, with normal review and approval. [GitHub evidence workflow](workflows.md#analyze-a-github-project)

### 4. Paid findings link to specific fixes

- List export blockers first. Each actionable finding with a reliable target opens the affected field, bullet, section, formatting control, or preview page and moves keyboard focus there. When a reliable target is unavailable, give a concrete next step. [ATS architecture](REZI-ARCHITECTURE.md#deterministic-ats-engine)
- Candidates can correct the finding manually or request contextual AI assistance, review and approve proposed improvements, and return to the updated report. The paid editor offers detailed corrective guidance, interactive finding navigation, live score recalculation, and AI-assisted improvements. The free report presents available scores, extracted text, and basic findings. [Readability and export workflow](workflows.md#6-check-readability-and-export) · [Acceptance criterion P0-12](PRD.md#v10--first-paid-release)

### 5. The free score covers technical readability and basic resume quality

- The original PDF is assessed for text extraction, reading order, section structure, basic field detection, formatting, completeness, bullet quality, repetitive wording, and other validated, measurable writing practices. Browser-based deterministic rules produce the same results for the same PDF and engine version. The assessment is job-independent and uses zero hosted AI calls. Label it as Resume Studio’s own assessment of the document. Employer ATS ratings and hiring predictions are outside its scope. [Public checker requirements](PRD.md#v10--first-paid-release)

### 6. Independent scores and a weighted overall ATS assessment

- Display technical readability and basic resume quality as separate scores out of 100. Each dimension has a full rubric and its own coverage. Start development of the overall ATS assessment out of 100 at 70% technical readability and 30% basic resume quality. Independently validate both rubrics and the final overall weighting before public release. [ATS architecture](REZI-ARCHITECTURE.md#deterministic-ats-engine) · [Public release evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)
- Withhold and explain each affected score if essential content cannot be assessed reliably. The overall ATS assessment requires both dimension scores. Job-specific matching remains a separate paid assessment out of 100 for a selected posting. Advanced semantic analysis remains paid. [Acceptance criteria P0-01 and P0-05](PRD.md#v10--first-paid-release)

### 7. PDF and DOCX have independent final review results

- Final review shows the selected resume and filename, with a validation status, ATS assessment, and issues for each format. The five states are **Pending**, **Validating**, **Passed**, **Failed**, and **Revalidation Required**. A format-specific failure has an explanation and corrective guidance. The other format remains downloadable if it has passed for the current revision and meets the shared download checks. [Export status meanings](PRD.md#4-flows-and-screen-specifications)
- A resume edit makes both formats’ earlier validation results stale. Download availability returns format by format after the updated file passes. A late result for an older revision cannot make an updated draft downloadable. [Export workflow](workflows.md#6-check-readability-and-export) · [Export architecture](REZI-ARCHITECTURE.md#final-document-exports)

### 8. Final review validates only requested formats

- Offer **Validate PDF** and **Validate DOCX**, with **Validate Both** optional. An unrequested format without a prior result stays **Pending**. Each format becomes downloadable after its own validation passes. [Export workflow](workflows.md#6-check-readability-and-export)
- Reuse eligible validated artifacts when relevant inputs and validation versions match. Repeat and concurrent requests share matching work. Relevant resume and configuration changes require fresh validation on request. Validation is deterministic with zero LLM calls, and the backend checks authorization, validity, and integrity again before delivery. [Export architecture](REZI-ARCHITECTURE.md#final-document-exports)

### 9. Candidates can edit the download filename

- Final review suggests a professional filename such as `FirstName_LastName_Resume.pdf` and lets the candidate edit it. The server sanitizes the name, prevents unsafe paths, and preserves the validated format’s extension. It applies the filename at delivery after the existing authorization and validity checks. [Filename requirements](PRD.md#4-flows-and-screen-specifications)
- A filename-only edit keeps the exact validated bytes, integrity hash, and ATS assessment and uses zero extra export credits, rendering, validation, or AI processing. Revalidation applies when the document or its validation requirements change. [Export architecture](REZI-ARCHITECTURE.md#final-document-exports)

## Production stack and data ownership

- **Hosted architecture.** The selected stack includes Astro and Vite/React on Cloudflare, Fastify on Render, Neon PostgreSQL, Clerk, and private R2 for retained artifacts. Inngest handles durable background work, Brevo sends transactional email, and Mastra runs editor AI workflows behind the shared AI service. Dodo Payments is the primary one-time payment provider, subject to seller, market, settlement, and live-payment verification. [Production stack](REZI-ARCHITECTURE.md#production-stack) · [Payment provider boundary](REZI-ARCHITECTURE.md#payment-provider-boundary)
- **Account data.** Neon is authoritative for account-owned drafts, version history, and confirmed facts. Account-scoped IndexedDB supports responsive editing, pending offline edits, and local recovery. Sync merges independent edits and surfaces conflicts for candidate resolution. For 12 months after the last pass expires, candidates can sign in for read-only recovery and download a portable backup. They can also request deletion. Restoring editable work requires an active pass. [Cloud authority decision](docs/adr/0001-cloud-authoritative-resume-and-fact-history.md) · [Expiry workflow](workflows.md#7-recover-or-delete-data-after-paid-access-ends)

### 10. Hosted recovery targets depend on the records

- V1.0 has a baseline RPO of at most 24 hours and RTO of at most four hours. Critical candidate records, including drafts, version history, and confirmed facts, have an RPO target of at most one hour. Payment and entitlement recovery targets near-zero permanent loss through durable transaction records and originating-provider reconciliation. [Recovery targets](PRD.md#disaster-recovery-targets)
- Use automated backups, point-in-time recovery where supported, local draft recovery, backup integrity verification, and regularly tested restoration. Actual prelaunch restores must verify the targets, preserve account isolation, reapply completed deletions, and recover payments and entitlements without duplicate charges or incorrect grants. [Recovery architecture](REZI-ARCHITECTURE.md#disaster-recovery) · [Release evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)

### 11. Portable backup limits come from restore benchmarks

- Before paid launch, benchmark small, medium, and large backups containing multiple resumes, histories, confirmed facts, and attachments. Measure time, memory, server workload, and cost. Use the results to set configurable backend limits on compressed and expanded size, file count, and individual attachments. Publish measured typical times for supported archive sizes as estimates. [Portable backup requirements](PRD.md#portable-backup-restoration)
- Show a preview, progress, and clear errors. Test corrupted archives, unsupported versions, malicious files, expansion protection, concurrent restores, and interruptions. Successful restoration and security tests are required before launch. Failed attempts preserve existing candidate records and leave no partial restored result visible. [Restoration evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)
- The versioned ZIP includes eligible candidate work and files with a manifest and integrity checks. A validated restore normally creates independent copies, preserves provenance and retractions, and leaves existing records intact. Historical actions stay inert, and archived data grants zero paid access or credits. [Portable backup scope](PRODUCT-INTERVIEW.md#features-agreed-in-the-product-interview)

### 12. Accepted restores continue in the background

- After the complete upload passes preliminary checks and the server durably accepts the confirmed restore, Inngest runs the job independently of the browser. Neon PostgreSQL holds its job ID, progress, status, and result. The candidate can return on any authenticated device. Before acceptance, they can safely resume or retry the upload or confirmation. Idempotency keeps replayed confirmations or job steps from restoring duplicate copies. [Restore architecture](REZI-ARCHITECTURE.md#portable-backup-restoration)
- Retry recoverable failures within configured limits, notify the candidate of completion or final failure, and commit the result atomically. Failed restores preserve existing records. An accepted account deletion request stops further work, prevents a restore commit, and suppresses notifications. Test these paths before paid launch. [Restore release evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)

### 13. Restore status is always visible and email is optional

- The Draft Library shows **Queued**, **Restoring**, **Completed**, and **Failed**, with progress, a successful restore summary, and safe retry guidance for errors. The authenticated owner can view the Neon-backed status on any device while Inngest runs the restore independently of the browser. [Restore workflow](workflows.md#3-edit-save-and-restore-a-version)
- Show **Email me when this restore finishes** unchecked at confirmation. Send a single Brevo transactional email on completion or terminal failure only for that opted-in restore. Include only a generic outcome and sign-in link. Deduplicate notifications across retries and track email delivery separately so email failures leave the restore result intact. [Restore architecture](REZI-ARCHITECTURE.md#portable-backup-restoration)

## AI, ATS, and document quality

### 14. Public scoring requires independent validation on locked PDFs

- Use a separate development dataset for tuning. Freeze both 100-point rubrics, the scoring rules, individual check weights, deduction thresholds, final overall weighting, and the applicable language settings before independent validation. Lock a set of **at least 60 original PDFs** spanning career stages, industries, languages, and layouts. Include paired clean and defective documents with isolated problems, technically readable resumes with weak writing, and professionally written resumes with technical defects. [Public validation requirements](PRD.md#public-checker-validation)
- Two qualified reviewers independent of engine development assess the locked set before seeing the engine output or each other’s assessments. Evaluate both dimensions, overall rankings, deduction accuracy, consistency, and unfair penalties. Require **at least 90% overall ranking agreement** on clear comparisons where both reviewers agree. Withhold the overall score whenever essential content cannot be assessed reliably. Identical PDFs assessed with the same engine version must produce identical results. [Independent validation evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)
- A passing public assessment gates public score publication and V1.0 paid launch. If it fails, refine the engine, freeze the corrected configuration, and repeat independent validation on a fresh locked set with the same acceptance criteria. Paid ATS scoring has its own independent release assessment. [Production release governance](REZI-ARCHITECTURE.md#production-release-governance)

### 15. One confirmed unfair deduction blocks release

- A reproducible deduction that both independent reviewers confirm is unfair blocks public score publication and paid launch. The **90% ranking gate** and **zero confirmed unfair deductions** gate each have to pass. [Public validation requirements](PRD.md#public-checker-validation)
- Every deduction requires a measurable, explainable, defensible reason. Evaluate fairness across career stages, languages, legitimate layouts, and nontraditional paths. Treat optional sections as inapplicable where appropriate, such as professional experience for a new graduate. Count an underlying defect once and base scores on what the resume supports. [Fairness requirements](PRD.md#fairness-and-deductions)
- Record the affected PDF, engine and rubric version, rule, score impact, and reviewer rationale. Reproduce and fix the issue, add a regression test, then freeze the corrected rubric and rerun independent validation on a fresh locked dataset. A test case could check whether an accurately extracted name such as “José” is incorrectly penalized by a spelling rule. [Fairness release checks](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)

### 16. Publish language coverage for each scoring dimension

- Publish the configurable, versioned list of languages with validated document-reading support and independently validated writing rubrics. Detect language deterministically in the browser where reliable and assess the original text in its original language. Each additional language requires independent validation of the applicable rubric. [Language requirements](PRD.md#scoring-language-coverage)
- Technical readability requires validated reading support and reliable document assessment. Resume quality requires a validated writing rubric and reliable coverage of essential content. The overall ATS assessment requires both. An unsupported language produces an explained **Unavailable** result for each affected score and carries zero deduction. Editing and PDF/DOCX export remain available for supported document languages when regular artifact checks pass. [Language requirements](PRD.md#scoring-language-coverage) · [Export workflow](workflows.md#6-check-readability-and-export)

### 17. Mixed-language scoring checks sections and content blocks

- Detect languages in individual sections and blocks. If any substantive section contains writing in a language without an independently validated rubric, identify the affected section or block and withhold resume quality and overall scores for the whole document. A candidate can still see technical readability when it is reliably assessable. An independently supportable finding can still be shown. [Mixed-language requirements](PRD.md#mixed-language-resumes)
- Proper names, company names, technical terminology, certifications, and incidental foreign-language phrases are exempt from the language-coverage restriction. The definition of substantive content and language-detection thresholds are configurable and versioned. Freeze and independently validate these settings before release. [Mixed-language release checks](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)
- Example walkthrough. A PDF with English work history and a substantive French projects section remains eligible for technical readability when both sections can be read reliably. If French writing has yet to qualify, the report identifies the projects section and withholds quality and overall scores. An incidental French company name alone leaves writing score eligibility intact. [Mixed-language requirements](PRD.md#mixed-language-resumes)

## Technical approach discussed for the free checker

**Parsing and scoring.** The proposed implementation uses the existing `pdfjs-dist` dependency, a browser worker, and TypeScript rules. Read the original PDF bytes, check the signature, and apply file-size, page, processing-time, and extracted-content limits. PDF.js supplies text, geometry, direction, and line breaks. Group fragments into lines and columns, compare extracted sequence with geometry and structure tags where available, and preserve the extracted text for inspection. Apply deterministic, versioned rules for document structure and measurable writing signals. [Prototype extraction code](apps/web/prototype/src/inspection.ts) · [PDF.js page API](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib-PDFPageProxy.html) · [ATS architecture](REZI-ARCHITECTURE.md#deterministic-ats-engine)

**Weights and deductions.** The early PDF-readability proposal illustrated the PRD’s 40/25/20/15 category split for extractability, order, structure, and field detection. It proposed full points for a pass, half for a warning, zero for a confirmed failure, and normalization over applicable checks. That discussion preceded the decision to score quality separately. The agreed **70/30** development starting point applies to the overall assessment. Checks, thresholds, severity bands, deductions, and the final overall weighting still need development and independent validation. [Earlier PRD rubric](PRD.md#2-outcomes-and-measurement) · [Current open questions](PRD.md#open-questions)

**File edge cases.** The technical proposal suggested an explained unscorable result for image-only, corrupt, locked, oversized, or timed-out files, and partial text display for mixed text and scanned pages. A content-bearing page that cannot be assessed reliably can require withholding one or more scores. Complex layouts are judged by observed extraction defects, such as interleaved columns or dates attached to the wrong entry. Deferring OCR in V1.0 was proposed during the technical discussion. [ATS architecture](REZI-ARCHITECTURE.md#deterministic-ats-engine)

**Shared engine and paid extensions.** The proposed design shares PDF extraction, normalization, and applicable rules, with distinct free and paid scoring profiles. The paid editor adds structured draft context, source-to-export comparisons, live findings navigation and guidance, posting-specific evidence matching, and approved AI changes. For final exports, independently validate the actual PDF and DOCX files and deliver the exact validated bytes. [ATS engine](REZI-ARCHITECTURE.md#deterministic-ats-engine) · [Final document exports](REZI-ARCHITECTURE.md#final-document-exports)

**Operating costs.** Public parsing and scoring run on the candidate’s device, with zero AI inference or server-side parsing cost per check. Project costs include hosting and serving the checker assets, any consented aggregate analytics, browser and mobile qualification, dependency maintenance, and independent review. Actual bandwidth and device latency still need measurement. [Production stack](REZI-ARCHITECTURE.md#production-stack) · [Acceptance checklist](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist)

## Validation and release requirements

| Gate | Required evidence |
| --- | --- |
| Public scoring | Pass the locked public assessment, including ranking agreement, zero confirmed unfair deductions, deterministic results, language coverage, and correct withholding of affected scores. This pass also gates publication of public scores. [Public validation](PRD.md#public-checker-validation) |
| Paid ATS scoring | Two qualified independent reviewers assess 60 locked cases across six job families against a frozen rubric. Require at least 90% ranking agreement on clear reviewer-consensus comparisons and zero overall document scores for exports that lose essential fields. Correct failures and review a fresh locked dataset. [Paid numerical scoring criteria](PRODUCT-INTERVIEW.md#features-agreed-in-the-product-interview) |
| Export reliability | Independently pass the multilingual PDF and DOCX matrix, check the exact synced revision and approved content, and verify that each download delivers the validated bytes after current backend checks. [Export architecture](REZI-ARCHITECTURE.md#final-document-exports) |
| Hosted recovery and portability | Demonstrate the disaster recovery objectives through actual restores. Verify account isolation, deletion replay and payment reconciliation, then pass portable ZIP security, workload, interruption, and durable job tests. Verify that failures preserve existing records. [Recovery targets](PRD.md#disaster-recovery-targets) · [Restore evidence](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist) |
| Accounts, payments, and economics | Verify account isolation, sync conflicts, deletion, AI and GitHub safeguards, live checkout, refunds, settlement, and entitlement reconciliation. Demonstrate at least **75% contribution margin** at full included quota before acquisition costs. [V1.0 release gates](v1feature.md#release-gates) |
| Operations and rollout | The human release owner approves the deployed version and catalog. Verify monitoring, emergency pauses, rollback, and primary and backup incident coverage for the first seven consecutive days. Open stages after stability review and recorded approval. [Release governance](REZI-ARCHITECTURE.md#production-release-governance) · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |

## Competitor references discussed

The comparison proposal uses synthetic files to inspect findings and extracted content. Rezi’s public materials describe rebuilding imported files in its template. Jobscan’s Match Rate uses a job description and is relevant to the separate paid job-match assessment. Differences are investigation cases for fixture evidence and independent reviewers. [Rezi checker methodology](https://www.rezi.ai/tools/resume-checker) · [Jobscan scanner methodology](https://www.jobscan.co/resume-scanner)

## Rezi signed-in screenshots supplied for reference

| Screen | What the screenshot shows |
| --- | --- |
| Resume dashboard | A create-or-drop entry tile, saved resume previews and modification times, sorting and view controls, usage counters, and recent jobs with a resume targeting action. |
| AI Resume Agent | A separate chat screen with a prompt field, options to attach a PDF or DOCX or select a dashboard resume, and suggested tasks for score improvement, targeting, and job matching. The task shortcuts are a reference for the approved in-editor assistant. |
| Sample library | Search by role or skill, category filters, sample previews, saved samples, and Pro indicators. |
| Resume review | A selected resume and document preview alongside turnaround choices, total and per-word prices shown for that document, reviewer notes, a formatting preference, and a review history tab. |

The screenshots document what was visible in the supplied signed-in session. They provide interaction references for future feature discussions. The V1.0 spec continues to defer live job discovery and standalone chat onboarding. [V1.0 later versions](v1feature.md#subsequent-versions)

## Where to resume

**Topic 4 of 7, Q18 · Open.** Should the public checker leave affected scores unavailable when it cannot reliably detect a substantive block’s language, even if the candidate supplies a language? The recommendation in the chat was to keep public language assignment deterministic and explain which block prevents assessment. For example, when a short set of achievement bullets cannot reliably be identified as Spanish or Portuguese, show any independently supported technical score and explain the unavailable writing and overall scores. The user paused the interview here to request this summary. [Current Q18 specification](docs/specs/v1.0/RS-007.md#approved-decisions-and-open-work)

| Open area | Decision or evidence still needed |
| --- | --- |
| Public scoring | Exact launch languages, the individual rule weights and deductions, substantive-content and confidence settings, and the final overall weighting. The 70/30 combination is the development starting point. Passing independent validation remains a release dependency. [Public validation requirements](PRD.md#public-checker-validation) |
| Backup and recovery | Benchmarked ZIP limits, typical restore times, and configured retry bounds. Actual restoration and recovery trials must still demonstrate the specified behavior and objectives before paid launch. [Portable backup requirements](PRD.md#portable-backup-restoration) · [Recovery targets](PRD.md#disaster-recovery-targets) |
| Commercial and launch settings | Final prices, quotas, refund terms, seller and settlement details, verified buyer markets, and release date. The `$19` and `₹799` prices are hypotheses. [Monetization](PRD.md#9-monetization-and-regional-rails) · [PRD open questions](PRD.md#open-questions) |
| Later versions | Live job discovery, text-based mock interviews, recruiter outreach, institutional sponsorship, direct Auto Apply, and the broader application workspace remain later-version scope. [Subsequent versions](v1feature.md#subsequent-versions) |

## Workspace references

| File | What it contains |
| --- | --- |
| [SPEC-INDEX-HISTORY.md](SPEC-INDEX-HISTORY.md) | Seven-topic review order, decisions through Q17, and the Q18 checkpoint. |
| [PRD.md](PRD.md) | Current product requirements, acceptance criteria, and open questions. |
| [v1feature.md](v1feature.md) | Agreed V1.0 scope and release gates. |
| [workflows.md](workflows.md) | Candidate journeys, operator publication, export, and restore behavior. |
| [REZI-ARCHITECTURE.md](REZI-ARCHITECTURE.md) | Hosted stack, scoring and artifact boundaries, durable jobs, and release governance. |
| [EXECUTION-PLAN.md](EXECUTION-PLAN.md) | Implementation phases, proposed data and API contracts, and acceptance evidence. |
| [PRODUCT-INTERVIEW.md](PRODUCT-INTERVIEW.md) and [GLOSSARY.md](GLOSSARY.md) | Agreed product requirements, prototype status, and shared terminology. |
| [README.md](README.md) and [RESUME-STUDIO-PROGRESS.md](RESUME-STUDIO-PROGRESS.md) | What the browser prototype supports and the current delivery stage. |
