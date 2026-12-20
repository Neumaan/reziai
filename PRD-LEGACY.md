# Product requirements for Resume Studio

**Status** Historical proposal · 12 December 2026  
**Product** A commercial resume tailoring and export workspace with original branding and design  
**Initial acquisition audience** English-speaking students, early-career candidates, and software and data professionals applying to a specific role

For current V1.0 scope, acceptance criteria, and delivery planning, see the [PRD](PRD.md), [feature specification](PRODUCT-INTERVIEW.md#first-paid-release-scope), and [execution plan](EXECUTION-PLAN.md).

## 1. Product decision

Help a candidate turn a resume and a job posting into a tailored PDF or DOCX whose claims they can substantiate. Show the evidence behind proposed changes. Let candidates inspect the text extracted from the actual PDF before they submit it.

Build on the existing browser editor. Preserve the launch architecture’s paid editing, browser-local drafts, explicit AI review, and signed-in recovery after paid access expires. Use a public synthetic sample to demonstrate the workflow before purchase. Market initially to the selected audience and keep creation available to other eligible English-speaking customers. Launch by supported market as signup, payments, data handling, and support are verified.

| Launch decision | Proposed direction |
| --- | --- |
| Primary promise | Tailor a resume to a specific role with changes you can explain in an interview. |
| Reasons to choose it | Posting-to-evidence links, candidate-approved changes, and an inspectable export in the same workflow. |
| Acquisition wedge | Candidates applying for software and data internships, new-grad roles, and early-career roles with project-heavy resumes. |
| Commercial model | Start with one paid 30-day pass plus a synthetic demo. Validate pricing and renewal behavior before expanding plans. |
| Scope boundary | One core workflow from import or blank draft to job-specific export. Separate later releases handle tracking, external project evidence, interviews, and organizational access. |

The [competitive research](REZI-COMPETITIVE-RESEARCH.md) documents public Rezi workflows, pricing, competitive overlap, and the limits of the available evidence. The [production architecture](REZI-ARCHITECTURE.md), [feature inventory](PRODUCT-INTERVIEW.md), and [workflow notes](workflows.md) provide implementation context. This PRD proposes bringing a basic job-specific copy, a project-first starter, and portable backup and restore into launch. Prices, sample sizes, and metrics here are proposed experiment settings.

## 2. Candidate problems and market evidence

| Candidate | Situation | Job to be done | First useful result |
| --- | --- | --- | --- |
| Student or new graduate | Has class projects, hackathon work, volunteer experience, or internships and few polished bullets | Translate a personal contribution into concise, credible evidence | Confirm a project detail and add one accurate bullet that answers a real requirement |
| Early-career software or data professional | Has an existing resume and several similar postings | Identify which parts of the existing resume support each role and generate focused edits | Export a targeted version while preserving the base resume |
| Career switcher | Has transferable experience with different terminology | Distinguish supported transferable wording from qualifications that require new experience | See existing evidence, plausible overlaps, and genuine gaps with clear explanations |
| Returning or expired customer | Needs a copy previously created on the same device | Retrieve the current draft or a saved export and manage local data | Sign in, download or delete the existing draft, and understand where it is stored |

Rezi already provides structured resume creation, targeted keywords, AI writing, a score, PDF and Word exports, duplication, and additional career tools. Teal and Huntr cover job tracking and tailoring, and Huntr documents base and tailored resumes. A generic builder, a keyword list, or duplication alone gives candidates little reason to switch. The proposed advantage is tying a posting phrase to a specific candidate fact, limiting what the assistant can add, and carrying that decision through to the exported file. Public evidence supports the competitive overlap. Willingness to pay for this workflow remains a product hypothesis. [Rezi tools and plans](https://www.rezi.ai/pricing) · [Rezi duplication](https://www.rezi.ai/rezi-docs/how-to-duplicate-your-resume) · [Teal product plans](https://www.tealhq.com/pricing) · [Huntr resume builder guide](https://help.huntr.co/en/articles/12824077-understanding-huntr-s-resume-builder)

For students, evidence prompts should ask about individual contributions, how a team worked, the decisions the candidate made, and the outcome. Technology lists alone cannot capture those details. NACE’s Job Outlook 2027 reporting highlights communication, critical thinking, professionalism, and teamwork in the participating employers’ entry-level assessments. Use this as input for prompt design and validate the workflow with the initial acquisition audience. [NACE entry-level resume findings](https://www.naceweb.org/talent-acquisition/trends-and-predictions/the-entry-level-edge-what-employers-want-to-see-on-student-resumes)

## 3. Product scope and user journey

### What exists today

| Capability | Prototype status | Work to reach commercial launch |
| --- | --- | --- |
| Structured editor | Editable sample and blank resume, built-in sections, ordering, undo and redo | Account-aware draft library, migration, import and correction, eligibility gates, responsive and accessibility verification |
| History and local data | Named snapshots, restore, and local deletion | Account-scoped storage, explicit backup and restore, job-specific copies, and read-only recovery |
| Writing and role targeting | Local writing rules, a starter skill dictionary, pasted posting, entry-level facts, and individual suggestion approval | Requirement extraction and source locations, stronger evidence classification, durable job context, evaluated AI gateway and revision binding |
| Exports | Browser PDF preview, reuse of the rendered PDF when downloading a current preview, reading-order inspection, one-page fitting, native Word layout, plain text and JSON export | Extend artifact checks across fallback renders, record revision metadata, add importable backup, and verify supported viewers and formats |
| Hosted commerce | Architecture defines accounts, billing, configuration and a hosted AI endpoint | Build and verify sign-in, catalog, checkout, server entitlements, AI metering, partner/provider policies, deletion and operational support |

See [prototype behavior](README.md), [runtime dependencies](package.json), [matching](apps/web/prototype/src/matching.ts), [assistant](apps/web/prototype/src/assistant.ts), [history](apps/web/prototype/src/history.ts), and [PDF inspection](apps/web/prototype/src/inspection.ts).

### First-session flow

1. Open the synthetic example and inspect a posting requirement, a grounded edit, and the extracted PDF text. See the price, access period, limits, and recovery rules before checkout.
2. Sign in and complete checkout. Show payment progress and resolve verified access. Return the candidate to their intended action when access is confirmed.
3. Choose blank, project-first starter, or import. Correct uncertain imported entries in a side-by-side review and save the structured draft. Allow export without job targeting.
4. Paste a job description and optionally save the job title and employer label. Create a targeted copy derived from the base revision. Show recognized requirements, what appears in the resume, confirmed details that could be used, and gaps.
5. Answer a targeted question if a gap needs evidence. Request AI review for a selected role or project, review the original and proposed wording and supporting facts, then accept, edit, or dismiss. Keep full manual editing available during provider downtime.
6. Review formatting and extracted PDF text. Download PDF or DOCX using the application’s requested format. Save the local revision used for the export and show where the file can be recovered.

### Example acceptance journey

A posting asks for SQL and dashboards and lists Tableau as preferred. A student’s project fact says they created weekly Power BI reports using SQL for a campus club. The dashboard requirement links to that source. SQL can be marked as shown when it is present in a specific resume line, or as a confirmed fact available to add when it is only in the source evidence. Tableau stays a distinct gap. A proposed bullet can mention the weekly reports, Power BI, and SQL. The candidate can inspect how those words were sourced before accepting. A proposal that adds Tableau, a higher level of responsibility, or an unsupported outcome returns a question or is rejected by validation. The exported PDF keeps the candidate’s contact text and experience headings extractable in the expected order. The base revision stays available when switching away from the target.

## 4. Launch requirements

**P0** is required for charging the public. **P1** follows validation of the core workflow. **P2** requires separate demand and feasibility evidence.

| ID | Priority | Requirement and acceptance |
| --- | --- | --- |
| FR-01 | P0 | **Synthetic demo and pricing.** Show an interactive sample or fixed, navigable walkthrough without login or real resume input. Show total price, currency, expiry, renewal terms, included formats, and review allowance before purchase. The demo uses synthetic examples and consumes zero hosted AI credits. |
| FR-02 | P0 | **Account and paid entitlement.** Verify identity and scope the editor to the application account. Grant access after the server verifies paid state. A checkout return alone has no effect on authorization. Replays, concurrent events, and delayed or out-of-order delivery converge to the authoritative billing state. Cancel, refund, inactivity, and expiry behavior are defined in the published catalog and help copy. |
| FR-03 | P0 | **Create and import.** Start blank, use a project-first starter, paste text, or import a text-based PDF or DOCX. Extract with code in the browser and show uncertain or unmapped content before saving. Allow corrections, preserve original section text in the review, and offer paste or blank recovery for corrupt, encrypted, image-only, unsupported, or over-limit files. A failed import leaves the existing draft intact. |
| FR-04 | P0 | **Edit and save.** Support contact, summary, experience, education, projects, skills, and certifications, with optional sections and keyboard-usable ordering. Autosave, show live save status, and keep undo, named snapshots, and restore. Handle unavailable storage, quota limits, and competing tabs without silently losing a draft. Offer a validated, schema-versioned JSON backup and restore. |
| FR-05 | P0 | **Analyze a pasted posting.** Parse supported requirements with their source snippets. Distinguish explicitly required, preferred, and unspecified terms and expose partial coverage when parsing fails to identify the full posting. Respect aliases, negation, ambiguous terms, and phrase boundaries. Let the candidate correct an uncertain requirement locally. Support drafting without a posting. |
| FR-06 | P0 | **Capture and inspect evidence.** Attach confirmed details to a role or project with stable references. Ask one focused question at a time. Distinguish personal contribution from team output, keep unsupported experience as a gap, and give the candidate control to correct or remove a fact. Private evidence is visible in the inspector and omitted from PDF and DOCX unless the candidate puts it into resume text. |
| FR-07 | P0 | **Propose a scoped rewrite.** Request review for a selected role or project. Show original, proposed, reason, and supporting fact references for each change. Accept, edit and confirm, or dismiss individually. Validate changed claims and reject a stale proposal if the underlying revision, bullet, or relevant fact changes. Failed or duplicate calls must follow the credit policy and preserve manual editing. |
| FR-08 | P0 | **Create a job-specific copy.** Save one working copy per candidate-selected target as needed and retain the source revision reference. Renaming or editing the target leaves the base draft untouched. Reopening the copy restores posting context and result state from that browser. Keep side-by-side revision comparison and submitted-application tracking as follow-up features. |
| FR-09 | P0 | **Inspect and export.** Generate original single-column standard and project-first variants in A4 and US Letter. Preview and inspect the same PDF bytes offered for download. Flag missing extracted content, unexpected order and overflow. Show the actual extracted text with a plain-text copy control. Word output uses native paragraphs and lists. Save the revision ID, format, template version, and time for successful handoffs to the browser’s download mechanism. |
| FR-10 | P0 | **Recovery and deletion.** Signed-in customers without active entitlement can list and export or delete their own existing local drafts. Show the browser-local storage limitation at onboarding and in recovery. Active customers can export a backup and restore in a supported browser. Hosted deletion and local deletion have separately explained scope. |
| FR-11 | P0 | **Support and operating controls.** Provide a support route for payment state, imports, and export issues. Allow authorized operators to publish supported catalog and quota changes at runtime, inspect aggregate failures, and pause inference. Error responses carry a support ID. Hosted logs and analytics exclude career content. |
| FR-12 | P1 | **Compare and track versions.** Show changes from the base or another revision. Allow a candidate to pin the exact export revision to a manually tracked application with a status and date. |
| FR-13 | P1 | **Project evidence import and writing prompts.** Start with user-pasted project descriptions, README excerpts, or portfolio links as references. For a later authorized GitHub connection, let candidates select repositories and review suggested evidence before saving facts. |
| FR-14 | P1 | **Interview prep from the submitted revision.** Generate text questions anchored to the approved resume and confirmed evidence. Let the user practice explaining decisions and scope. Validate demand for audio separately. |
| FR-15 | P2 | **Coaching and organizations.** Test permissioned coach review, invite controls, and cohort reporting with a small institutional pilot. Add stronger tenant identity, auditability, and buyer-specific data controls before broader sale. |

### Interaction and failure requirements

- Blank state offers import and a project-first start. The candidate can skip the posting and AI. A user can complete the full manual path without model credentials.
- For a missing qualification, provide **Add evidence** and **Leave as a gap**. A generic instruction to insert a keyword creates pressure to overstate experience.
- Use **Resume readability** for file and content structure, **Job relevance** for writing aligned with the supplied posting, and **Writing feedback** for suggestions. Show source snippets, applicable checks, and limitations before any aggregate. A posting with no recognizable requirements has no coverage percentage.
- The candidate can keep a readable two-page resume. One-page fitting operates within typography limits, previews the change, and preserves content. Present any validation failure and format-specific recovery action before export. Support a clear save-state announcement, keyboard focus management, and status messages that do not rely on color.
- A provider timeout preserves the draft and explains whether a retry is available. A failed payment leaves existing drafts recoverable under their current access. If an entitlement cannot be verified during an outage, preserve work already written and explain pending access. For a short-lived previously verified entitlement, define the permitted read and write windows explicitly in implementation.

## 5. How to build the core workflow

### Document, evidence, and revision model

| Record | Key fields and ownership |
| --- | --- |
| Resume draft | Account-scoped local ID, schema version, active revision ID, source kind, title, structured sections, and presentation settings |
| Revision | Stable ID, parent ID, draft ID, origin, save time, and immutable content snapshot at named saves and export milestones |
| Job target | Local ID, originating revision, optional role and company labels, pasted text, and current targeting ruleset version |
| Requirement | Job target ID, original source snippet, normalized label, type, required/preferred/unspecified status, and extraction confidence |
| Candidate fact | Stable local ID, related role or project, candidate-confirmed text, confirmation time, personal or team scope, and optional private source reference |
| Evidence link | Requirement and source IDs, source snippet, match type, and state for present, confirmed outside the resume, related, ambiguous, or missing |
| Edit proposal | Base revision and target bullet IDs, original and suggested wording, cited facts, validation result, and approval status |
| Export record | Revision ID, selected format, renderer and template versions, filename, and optional local checksum when available |
| Hosted commercial records | Account, provider-to-account mapping, plan and entitlement, payment events, review operations and usage, policy versions, and support identifiers |

Use existing `Resume`, `Entry`, bullet, matching, and renderer types as the migration base. Version local storage and backup schemas. Preserve installed-browser drafts by offering a visible one-time restore or claim flow, with explicit account selection on shared devices and an idempotent migration. A job-specific branch copies a known revision and owns its edits. A removed fact invalidates open proposals and marks related evidence for review. Historical export metadata describes what was exported when the candidate approved that version.

### Local import and analysis

- **PDF and DOCX.** Run extraction in a bounded browser worker. PDF.js returns text items and coordinates, which help recover line order when it is ambiguous. For DOCX, use a bounded ZIP/XML reader, with separate limits on compressed size and expansion. Group headings and entries using deterministic rules, attach confidence and source positions, and present uncertain fields for review. Begin with proposed limits of 5 MiB, 10 PDF pages, and 25 MiB expanded DOCX content, then tune on fixtures. [PDF.js text API](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib-PDFPageProxy.html#getTextContent)
- **Posting requirements.** Parse headings and lines, find versioned phrase-boundary matches, normalize known aliases, and conservatively label preferred and required wording from the posting. Show the original snippet for manual correction. Keep unsupported requirements visible as unclassified snippets when detectable. Treat a credential, minimum years, location, and work-authorization criterion as distinct from a keyword match. A related tool or overlapping employment period cannot establish qualification.
- **Evidence classification.** Match against resume lines and confirmed facts with entry and bullet IDs. Prefer the longest recognized phrase and count each requirement once per group. Treat ambiguous wording, negation, and related concepts as review items. Keep relevant unrecognized requirements visible for the candidate to classify. Seed role coverage with a versioned, attributed subset of O*NET and label the locale. Add ESCO when validating multilingual breadth. [O*NET database](https://www.onetcenter.org/database.html) · [ESCO downloads](https://esco.ec.europa.eu/en/use-esco/download)
- **File inspection.** Render once for the selected revision and check the same PDF offered for download. Compare extracted contact and heading text against expected document order, inspect missing content and overflows, and show extraction errors explicitly. Separately test DOCX native text, paragraph order, and page variation across supported viewer samples. Greenhouse documents formatting that can interfere with parsing and separately documents employer-configured application rules based on screening answers. Report our own checks without assigning an ATS pass probability or promising hiring outcomes. [Greenhouse parsing guidance](https://support.greenhouse.io/hc/en-us/articles/200989175-Unsuccessful-resume-parse) · [Greenhouse application rules](https://support.greenhouse.io/hc/en-us/articles/203105595-Application-rules-overview)

### Hosted AI and commercial controls

1. The editor sends a task-scoped request on an explicit action. Keep it to selected bullet text, a bounded list of confirmed facts, relevant requirement hints, and draft revision metadata. Filter recognizable contact details on the client and the server. Show the candidate the scope of what can be sent. Free text can still contain personal or confidential information.
2. The service verifies the session and plan, validates input, enforces rate and budget limits, and reserves one operation using an idempotency key. Only approved model endpoints receive real user content under reviewed data-handling terms. Avoid sending raw uploads or full posting text for a scoped review.
3. The model produces structured proposed edits with source IDs or asks a focused evidence question. Validate that each source belongs to the scoped request and that material additions are supported. Rules guard numbers, dates, credentials, named tools, and ownership changes. Since entailment checks can miss errors, require candidate review and evaluate unsupported claims directly.
4. Return the validated result and bind it to the original revision. The candidate approves a single change in the browser. If the source changed, discard the stale suggestion or regenerate after confirmation. Settle at most one customer review for a successful operation, including a valid response that finds no useful changes. Show that rule and remaining quota before the action. Record provider attempts separately from candidate allowances.
5. Billing verifies signed payment events, de-duplicates event IDs, and reconciles delayed or divergent state against the billing provider. Entitlement uses the latest authoritative state with a stored access window. Keep controlled recovery for verified accounts and test common failure states before enabling live checkout. [Dodo webhook documentation](https://docs.dodopayments.com/developer-resources/webhooks)

Use the existing React and Vite editor with browser PDF and Word rendering. The production plan assigns marketing to Astro, the API to Fastify, account identity to Clerk, commercial records to Neon/Postgres, billing to Dodo, and hosted AI workflows to Mastra through `AiService`. The [production architecture](REZI-ARCHITECTURE.md#production-stack) specifies deployment, configuration, and policy boundaries. Version template, schema, extraction, matching, AI policy, and prompt changes to support quality evaluation and rollback.

### Reliability, privacy, and usability targets

| Area | Proposed launch target and verification |
| --- | --- |
| Responsiveness | On an agreed mid-range laptop fixture, local matching p95 under 250 ms after debounce, two-page PDF refresh p95 under 2 seconds after debounce, and supported text-based import p95 under 4 seconds. Define the hardware, file size, and warm or cold state before measuring. |
| Model latency | Scoped AI response p95 within 12 seconds under pilot load. Use a 25-second overall deadline with a clear retry state. Typing, local checks, preview, and download incur zero model calls. |
| Availability | Proposed 99.5% monthly target for checkout and authenticated service after launch. Track AI separately. An entitled session can use local editing and export within its verified access window during a model outage. |
| Accessibility | Target WCAG 2.2 AA for public site and editor. Verify checkout handoff, keyboard navigation and reordering, logical focus, form errors, and screen-reader status on both narrow and wide layouts. [W3C WCAG 2.2](https://www.w3.org/TR/WCAG22/) |
| Data handling | Files, job targets, evidence, and drafts are browser-local by default. Analytics receives an allowlist of minimal event metadata. Review payloads are transient subject to documented provider retention. Logs, traces, and crash reports exclude resume content and credentials. Provide an account deletion workflow and explain retained billing records and provider or backup expiry in the policy. |
| Recovery | Explain that account login alone will not restore files on a new device. Provide portable JSON backup to active accounts and same-browser export and local deletion to signed-in expired accounts. Test migration, storage pressure, refresh, expiry, account switching, and concurrent tabs. |
| Market release | Confirm eligibility and data handling in each initial market, including applicable signup, payment, and younger-user requirements. Enable younger cohorts when their eligibility and consent flows are verified. [GDPR official text](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng) · [FTC COPPA Rule](https://www.ftc.gov/legal-library/browse/rules/childrens-online-privacy-protection-rule-coppa) |

## 6. Extra features ranked by customer value

Public competitors already show the reasoning behind edits, support base and tailored resumes, or import project material in various workflows. The product advantage depends on how consistently these parts work together, how quickly candidates reach a good export, and whether the evidence holds up to scrutiny. [Huntr Resume Tailor](https://huntr.co/product/resume-tailor/) · [Evidence-backed resume workspace](https://github.com/DaveVoyles/resume-builder) · [Open-source GitHub project evidence importer](https://github.com/carlwelchdesign/jobsearch-dashboard-ai/blob/main/docs/USER_GUIDE.md)

| Rank | Feature and user value | Smallest validation and decision gate | Effort |
| --- | --- | --- | --- |
| 1 · P0 | **Requirement-to-evidence review.** See the posting phrase, supporting fact, and proposed change together. Prompt for individual contribution, context, and outcome when a claim is missing. | Compare with a generic rewrite or top incumbent on the same synthetic or consented cases. Ship when candidates understand the source of each change and reviewers detect fewer unsupported material claims without a meaningful completion penalty. | Medium |
| 2 · P0 | **Inspectable export.** Read the actual PDF’s extracted text, with a warning linked to any missing content or ordering problem. | Seed malformed fixtures and test candidate interpretation of their causes. Ship when extraction and its limitations are clear and users can complete the recommended correction. | Medium |
| 3 · P0/P1 | **Job-specific history and submission versions.** Start with local copies. Add a private comparison and a pinned export revision linked to a manually recorded application. | Ask users to tailor three variants and recover the correct one one week later. Expand when repeat tailoring and retrieval show clear demand. | Medium |
| 4 · P1 | **Project-first mode and GitHub evidence.** Ask candidates about work they owned. Suggest evidence from selected public repository material and add explicitly authorized connections if useful. Dependencies, README text, commits, or merged changes are leads. Require the candidate to confirm ownership and scope. | Start with pasted project text. Test a read-only public repository workflow with opt-in before adding permissions for private repositories. Proceed when it yields additional candidate-confirmed, reviewer-usable project detail at lower effort than questions alone. [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app) | Medium to high |
| 5 · P1 | **Interview practice tied to submitted claims.** Generate questions on approved bullets, individual responsibility, design choices, and outcomes. Surface the candidate’s confirmed facts when reviewing answers. | Pilot a text-only practice session from an exported revision. Measure completion and perceived relevance. Make recording or speech processing its own consent and cost decision. | Medium |
| 6 · P1/P2 | **Qualification-gap follow-up.** Distinguish a missing phrase from a qualification the candidate still needs. Let the candidate save one chosen practice activity or learning goal. | Compare with a generic missing-keyword checklist. Track whether candidates can identify genuine gaps and return after taking action. Launch resources for a few validated roles first. | Medium |
| 7 · P2 | **Permissioned coach or career-center review.** Let a candidate share a particular revision and selected evidence with a coach or campus career center. | Run a small paid pilot with named reviewers and time-limited sharing once hosted sharing, deletion, and tenant controls exist. Measure review turnaround and renewal intent. | High |
| 8 · P2 | **Country presets, portfolio publishing, or optional sync.** Country presets adapt headings and conventions. A public portfolio reuses separately approved claims. Opt-in sync helps customers who work across browsers or devices. | Track lost-device recovery and localization requests and validate one use case at a time. Require versioned locale rules, private or revocable sharing, and market-specific data policy before rollout. | High |

Keep cover letters as a small follow-up tied to confirmed facts if research shows they drive purchase or retention. Defer mobile job discovery, auto-apply, general-purpose chat, public MCP or developer API, voice interviews, and a human-review marketplace until one has a strong demand signal and an owner for the integration or service. Rezi offers several of those already. Each would add a distinct operational commitment to this product. [Rezi pricing and feature list](https://www.rezi.ai/pricing) · [Rezi developer API](https://www.rezi.ai/api) · [Rezi MCP documentation](https://www.rezi.ai/rezi-docs/resume-mcp-server)

## 7. Packaging, economics, and acquisition

### Pricing experiment

| Offer | Candidate terms | Decision |
| --- | --- | --- |
| Public demo | Synthetic sample, no account, and no model calls | Show the full value of evidence review and export inspection before asking for payment. Measure demo-to-checkout behavior. |
| 30-day pass | Proposed $19 one time for 30 days of editing, targeting, versioning, PDF and DOCX export, and up to 100 AI reviews. No automatic renewal. | Start with one product and make the expiry and review allowance explicit. Revisit the review cap using pilot usage and measured cost. |
| Monthly plan experiment | Proposed $19 for the same 30-day scope with clearly disclosed renewal and cancellation. | Test willingness to renew at equal initial price in a later experiment. Count net revenue and repeat use over 60 days. Wait for enough traffic for a meaningful comparison. |
| 90-day option | Proposed $49 one time for 90 days, with a clearly defined usage pool before sale. | Evaluate when repeat purchase and longer job-search activity justify another purchase option. |

Rezi advertises $29/month, $57/quarter, and $149 lifetime. Teal lists a $29 monthly tier alongside a free product and other periods. Kickresume lists $24 monthly on its English USD pricing page and a free tier with downloads. Those offers set expectations for free evaluation and transparent pricing. They provide a comparison point for this experiment. [Rezi pricing](https://www.rezi.ai/pricing) · [Teal plan details](https://help.tealhq.com/en/articles/9530153-teal-vs-teal) · [Kickresume pricing](https://www.kickresume.com/en/pricing/)

### Illustrative contribution per $19 pass

Assumptions in USD as of the research date. Dodo’s published standard U.S. card or wallet rate gives a $1.16 payment fee on a $19 one-time pass. Other methods, markets, and subscription charges can change the result. Use the published GPT-6.1 Terra text rates of $1 per million input tokens and $5 per million output tokens as a cost benchmark. An assumed 1,800 input tokens plus 350 billable output tokens costs $0.00355 per attempt at those rates. Count all billed output, including any billed reasoning, when replacing this estimate with pilot results. Model selection depends on task quality, measured costs, and approved data terms. [Dodo pricing](https://dodopayments.com/pricing.html) · [OpenAI model pricing](https://developers.openai.com/api/docs/models/gpt-6.1-terra)

| Per purchase | Baseline assumption | High usage and support assumption |
| --- | ---: | ---: |
| Gross purchase | $19.00 | $19.00 |
| Payment fees | $1.16 | $1.16 |
| AI reviews and attempts | 20 reviews × 1.15 attempts × $0.00355 = $0.08 | 80 reviews × 1.25 attempts × $0.00355 = $0.36 |
| Variable hosting and operations allowance | $0.75 | $1.50 |
| Support allowance | $0.75 | $3.00 |
| Contribution before fixed costs and acquisition | **$16.26 (85.6%)** | **$12.98 (68.3%)** |

These scenarios assume domestic payment, no refunds or disputes, and no sales-tax impact on the modeled price. They exclude salaries, fixed vendor commitments, currency conversion, and acquisition. Track actual provider spend per review, support minutes per purchase, payment mix, refunds, and any variable vendor fees. Calculate cost per acquired paying customer from attributed spend and use realized 60-day net contribution to decide when paid acquisition can scale.

### First acquisition channels

| Channel | Test | What to measure |
| --- | --- | --- |
| Developer and student communities | Recruit opt-in pilot users through campus clubs, bootcamp alumni groups, and developer communities. Offer a live walkthrough using a synthetic application. | Qualified participants, task completion, interviews booked for product research, and conversion to a paid pilot |
| Search | Start with original software internship, data analyst, and project-heavy resume examples. Each page shows a realistic requirement, source evidence, and before-and-after output. | Qualified traffic, demo completion, checkout starts and confirmed purchases by entry page |
| Career advisers | Give two or three advisers a synthetic demo and observe their resume review process. Offer a small paid institutional pilot after evidence and privacy controls are ready. | Adviser referral intent, referred candidate activation, permission and procurement needs |
| Product referral | Ask after a useful export whether the candidate wants to share the public demo link. Keep the referral independent of their document. | Referral click-through and attributed paid conversion |

## 8. Measurement and validation

The primary product metric is the **percentage of new paid accounts that successfully initiate a usable PDF or DOCX download within 24 hours**. A usable export has content, passes P0 structural checks applicable to its format, and is handed to the browser. The metric does not assume the browser saved the file successfully or that the candidate submitted it. Track targeted exports as a separate cohort when the candidate adds a posting. Establish baselines in the pilot and revisit targets after observing real user behavior.

| Question | Measure | Proposed initial gate |
| --- | --- | --- |
| Can candidates finish quickly? | Moderated task success and median time from opening an eligible editor to an export. | At least 12 of 15 moderated participants complete their assigned path without help. Median at or below 10 minutes for an existing resume plus posting on supported inputs. |
| Do paying candidates get the promised outcome? | First valid export handoff within 24 hours, reported with numerator, denominator, and consent coverage if applicable. | At least 65% in the first 50 eligible observed paid accounts as a directional signal. Investigate import, checkout, and preview exits before broad rollout. |
| Does matching expose the right requirements? | Human-labeled requirement precision and recall on held-out postings in the supported role set, including aliases, negation, and unfamiliar vocabulary. | At least 90% precision and 80% recall on the initial labeled set. Audit explicit required vs preferred labeling independently. |
| Do suggestions preserve facts? | Material unsupported additions in suggestions exposed to candidates, rejection rate, and blind editorial judgment. | Zero exposed material unsupported claims in at least 200 labeled release trials. In a paired human review of realistic edits, seek a clear preference for supported improvements while retaining a usable suggestion rate. |
| Do documents remain readable? | Extracted text, order checks, and manual viewer results on synthetic and consented fixtures. | All P0 export fixtures pass essential content checks and all intentionally unreadable fixtures show a clear diagnostic. Include multi-page, accented names, a long bullet, missing glyphs and wide links. |
| Does the experience justify payment? | Paid conversion from qualified demo traffic, refund rate, support burden, and repeat pass or renewal at 60 days. | Compare the $19 offer with other periods only after the funnel is stable. Early signals are paid transactions at the disclosed price and positive contribution after measured variable costs. |

### Study design

1. Interview 12 to 15 candidates across the first two segments and two to three advisers. Ask candidates to show a recent application workflow and how they revised a real bullet. Obtain consent before storing their material. Use synthetic equivalents for product demos and QA wherever feasible.
2. Use the same three scenario types across our product and incumbent evaluation. Cover a clean upload, a project-only candidate, and a layout that can confuse parsing. Include an ambiguous abbreviation, a true skill gap, and an unsupported result. Record setup time, correction time, whether a claim is supported, number of completed exports, and candidate understanding of file checks. Disclose which plans and product versions were actually exercised.
3. Set aside 60 postings across internship, junior software, and junior data roles, with a mix of structured and unstructured descriptions. Have two people independently label a shared subset and adjudicate differences. Keep the held-out release set separate from taxonomy and prompt tuning. Use consented or synthetic resumes in evaluation and record their provenance.
4. Test at least 200 AI cases covering metrics, dates, qualifications, team claims, negation, similar technologies, stale revisions, noisy imports, and adversarial text in a posting. Track unsafe outputs caught by validation and proposals that escape it separately. Track zero useful suggestions as a quality signal alongside groundedness.
5. Run a limited paid pilot after checkout and recovery work. Ask for direct feedback after export and follow up on application outcomes only with consent. Report voluntary interview and offer data with the response denominator and collection window. Treat it as observational feedback.

Collect product events such as `demo_completed`, `checkout_started`, `payment_confirmed`, `import_completed`, `target_created`, `review_completed`, `proposal_accepted`, `export_handoff`, and `recovery_exported`. Use categorical error and format fields, approximate duration, cohort or test versions, and minimized account attribution as permitted. Exclude names, file names, employer text, role titles, posting URLs, raw inputs, and resume content. Measure from the server where it owns the outcome and from the editor where only the browser observes it. De-duplicate retries and define retention before production tracking.

## 9. Delivery and release gates

| Sequence | Deliverable | Exit condition |
| --- | --- | --- |
| 1 · Product and document proof | Reuse the prototype. Add import review, project-first template, job copy, evidence classification, and exact-PDF inspection in a candidate-facing vertical slice. | Candidate can create, correct, tailor, approve, and export a file. Representative PDF and DOCX fixtures pass. Test the same task on the leading alternatives. |
| 2 · Paid pilot foundation | Ship the public demo, Clerk sign-in, Dodo checkout, account-scoped migration, server-side entitlements and recovery. | Fresh purchase, delayed payment, duplicate events, refund, expiry, and resume export after expiry work in provider sandbox and controlled production checks. |
| 3 · AI and quality gate | Connect evaluated provider, structured proposals, budget and usage, policy controls, accessibility, and operational monitoring. | Grounding, performance, data handling, import limits, production rollback and support checks pass. Candidate can export when AI is unavailable. |
| 4 · Limited paid release | Enable the first verified markets and onboard early customers through targeted acquisition. | First real transactions, reviewed support workload, and measured export success. Resolve issues affecting payment, privacy, document loss, or misleading results before wider distribution. |
| 5 · Product expansion | Add comparison and application history, then test GitHub evidence or submitted-claim interview practice. | Advance the feature with the strongest demonstrated effect on repeat use, paid conversion, or candidate quality. |

Release verification includes a combined smoke test from public demo to checkout, import, supported revision, rewrite approval, PDF and DOCX export, expiry recovery, and deletion. Also test no-model mode, concurrent checkout events, retries and refunds, cross-account isolation on a shared browser, corrupted and image-only imports, unavailable storage, old backups, exact PDF preview/download consistency, keyboards and screen readers, and sensitive-content filtering in logs. Use the [architecture acceptance checks](REZI-ARCHITECTURE.md#acceptance-checks) for implementation detail.

### Open decisions and risks

| Risk or decision | Evidence needed to resolve it |
| --- | --- |
| Upfront payment may reduce conversion in a category with mature free tools. | Demo completion and checkout behavior, purchase interviews, and a deliberate test of pricing and packaging once baseline traffic is sufficient. |
| Evidence prompts may slow the path to an export. | Compare a short prompt on a single material gap with the same flow using manual editing. Measure time, completion, and reviewer-rated accuracy. |
| Local-first storage can surprise users switching browsers or devices. | Test storage disclosure and backup restore. Measure recovery contacts before adding sync or optional hosted backup. |
| A narrow taxonomy can produce sparse or misleading results. | Publish the supported role scope, expose unmatched requirements, and keep a held-out set indexed by role and language. |
| Younger audiences and global eligibility add market-specific dependencies. | Verify supported jurisdictions, billing eligibility, data terms, consent and deletion workflows, and processor commitments before enabling each segment. |
| Positioning may be easy to copy. | Test repeat use on multiple real targets. Invest in domain-specific evidence prompts and file quality when they prove consequential. |
| Some target applicants may prefer a mobile-only workflow. | Measure device mix and completion. Support a responsive web journey first and assess whether demand warrants a dedicated client. |
