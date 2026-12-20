# Rezi AI — Resume Builder Workflow and Technical Research

Research date: 14 December 2026

## 1. Scope and evidence

This report describes the resume builder, not the wider career platform. **Documented** means supported by Rezi's public product or API documentation. **Proposed** means a plausible implementation for Resume Studio, not a verified Rezi technology. Rezi's private source code, model routing, prompts, frontend framework, database, hosting and rendering libraries were not inspected. No authenticated hands-on product test was performed.

## 2. End-to-end workflow

```mermaid
flowchart TD
 A[Dashboard] --> B{Creation method}
 B --> C[Manual entry]
 B --> D[PDF or DOCX import]
 B --> E[LinkedIn import]
 B --> F[Conversational agent]
 C --> G[Editable resume]
 D --> G
 E --> G
 F --> G
 G --> H[AI writing and manual edits]
 H --> I[Optional job targeting]
 I --> J[Score and recommendations]
 J --> K[Template and preview]
 K --> L{Review complete?}
 L -->|No| H
 L -->|Yes| M[Export or share]
 M --> N[Duplicate for another role]
```

Rezi's creation guide documents multiple entry paths, optional job targeting and reusable resume copies [1]. The final review combines editing, analysis and output [2].

## 3. Creation and import

### Documented behavior

A candidate can create a blank resume, transfer an existing document, import a LinkedIn profile using Rezi's extension, or work conversationally with the agent. Setup includes experience level, language and optional target role. Imported information is editable and should be checked against the source [1].

### Proposed implementation

- Manual creation initializes a versioned resume record.
- PDF import extracts text, page coordinates and reading order; DOCX import reads paragraphs, lists and tables from OOXML.
- Normalize sections, dates, contact fields and bullet entries. Use deterministic rules first; use schema-constrained AI extraction only for ambiguous content.
- Flag missing or uncertain fields rather than inventing values. For scanned PDFs, offer a separately tested OCR path or manual entry.
- Show an import review screen with the source and reconstructed resume side by side.
- Store the approved structured content separately from its design. Do not attempt to preserve arbitrary original layouts by default.

Potential technologies: PDF.js, Mammoth, ZIP/OOXML parsing, Zod, TypeScript, optional OCR. These are recommendations, not confirmed Rezi libraries.

## 4. Resume data model and editor

Rezi's public Create Resume API accepts a resume object and a separate template choice; it returns a stored identifier [3]. This establishes a public structured-data interface, not its private database design.

Proposed model:

```ts
interface Resume {
  id: string;
  ownerId: string;
  revision: number;
  title: string;
  language: string;
  experienceLevel: string;
  contact: Contact;
  summary: string;
  experience: Experience[];
  education: Education[];
  projects: Project[];
  skills: Skill[];
  certifications: Certification[];
  sectionOrder: string[];
  design: TemplateConfig;
  targetJobId?: string;
}
```

Each entry and bullet should have a stable ID. Keep formatting configuration, confirmed facts and target-job records separate. This enables localized updates, undo/redo, job-specific copies and independent rendering.

Editor flow: edit field -> validate -> update local state -> refresh preview and deterministic findings -> debounce cloud autosave -> acknowledge revision. Use optimistic concurrency and three-way merging for independent edits; require resolution of overlapping edits before export.

Proposed technologies: React, Tiptap, Zustand, IndexedDB, PostgreSQL, Drizzle, Fastify, Zod/oRPC.

## 5. AI writing features

Rezi documents bullet generation and rewriting, including options that emphasize quantitative results. Candidates must verify generated numbers [4]. Its creation guide also describes summary generation [1].

| Feature | Proposed input | Proposed output |
|---|---|---|
| Bullet generation | Role, facts, optional job context | Candidate-reviewed bullet options |
| Rewrite | Selected bullet and facts | Alternative wording |
| Shorten | Selected text and length limit | Concise equivalent |
| Summary | Relevant career facts | Professional summary |
| Keyword insertion | Requirement and supporting evidence | Relevant proposed edit |
| Full resume generation | Candidate profile and target role | Structured draft |

Use a shared generation gateway with task-specific prompts, output schemas, token limits and timeouts. Avoid a full agent loop for a simple rewrite. Send only relevant sections, not the entire resume for every request.

Example structured response (proposed):

```json
{"patches":[{"bulletId":"b1","text":"Developed REST APIs using Node.js.","factIds":["f1"],"newClaims":[]}]}
```

Validate the patch against the current revision. New or strengthened factual claims require explicit candidate confirmation separate from wording approval. A model-generated fact ID is not proof; check it against the authoritative repository. Never fabricate metrics, ownership or skills. A corrected fact invalidates dependent pending suggestions and blocks affected new exports until resolved.

## 6. Conversational AI Resume Agent

Rezi documents an agent that accepts an attached resume, offers preset tasks for improvement, targeting and job finding, and supports follow-up prompts [5]. Its agent product page states that it operates on a copy, preserving the original [6]. The exact orchestration framework and tools are undisclosed.

Proposed bounded agent workflow:

```mermaid
flowchart TD
 A[Prompt and selected resume revision] --> B[Classify task]
 B --> C[Read relevant facts and requirements]
 C --> D[Plan scoped edits]
 D --> E[Generate structured patch]
 E --> F[Validate schema and claims]
 F --> G{New factual claims?}
 G -->|Yes| H[Request candidate confirmation]
 G -->|No| I[Review wording]
 H --> I
 I --> J[Apply approved patch to current revision]
 J --> K[Refresh preview and findings]
```

Suggested tools: getResume, getConfirmedFacts, analyzeJobDescription, proposePatch, checkClaims, calculateScore, updateTemplate and previewResume. Tool execution must enforce account ownership, revision checks, quotas and consent. Treat imported documents and job postings as untrusted data, not agent instructions. Limit steps, tokens, retries, tool calls, elapsed time and monetary spend. Pause for missing facts instead of looping indefinitely.

Proposed technologies: Mastra for orchestration, Vercel AI SDK for model calls and structured output, Langfuse for redacted operational tracing. No evidence establishes that Rezi uses these packages.

## 7. Job description targeting

Rezi's keyword-targeting guide describes supplying job details, comparing extracted terms against resume content, and editing or generating bullets to address gaps [7]. This workflow does not require a live job feed.

Proposed pipeline:

1. Normalize pasted job description and extract requirements with evidence spans.
2. Classify required versus preferred skills, qualifications and responsibilities.
3. Normalize aliases and match exact tokens (Java must not match JavaScript).
4. Use semantic similarity to surface related evidence, not to assert skills automatically.
5. Show matched, related, missing and uncertain requirements separately.
6. Propose truthful edits linked to confirmed candidate facts.
7. Recompute coverage after accepted changes and save a job-specific resume copy.

Potential technologies: TypeScript rules, skill taxonomy, PostgreSQL full-text search, optional local embeddings or pgvector, schema-constrained LLM extraction. Benchmark false positives and multilingual matching before selecting models.

## 8. Rezi Score: documented behavior

The detailed checker FAQ describes a weighted score out of 100, with up to 23 checks on free access and 27 on Pro. Four scoring groups cover writing, formatting, optimization and general resume conventions. The overall readiness view summarizes results. Page length has the largest individual weight; experience level changes some limits. Entry-level checks contribute separately for individual resume entries [8].

A crucial distinction: saving a target keyword list contributes to Rezi's optimization check, but the actual proportion of matching keywords is evaluated separately [8]. The score is proprietary feedback, not an employer's ATS result.

The public Score Resume API exposes an overall result, category scores and individual check results for a stored resume [9]. The exact weights and internal algorithms are not public.

### Proposed Resume Studio engine

| Layer | Function | Technology |
|---|---|---|
| Rules | Completeness, dates, wording, lengths, formatting | TypeScript, dictionaries, schema validation |
| Parsing | Compare actual export against expected content | PDF.js, OOXML extraction |
| Matching | Skills and requirement coverage | Tokenization, aliases, optional embeddings |
| Contextual review | Clarity, evidence gaps, suggestions | On-demand LLM |

Keep deterministic feedback fast and independent of inference. Separate readability, writing quality and job relevance. Any combined numerical score must use a versioned, independently validated rubric; no invented weights should be presented as proven. Distinguish provisional editor feedback from actual format-specific export results. Withhold the combined score when essential information disappears from the export.

For Resume Studio's agreed launch gate, use 60 locked cases across six job families, two blinded independent reviewers, at least 90% agreement on clear agreed ranking comparisons, and zero combined scores for exports missing essential information. Failed validation requires correction and a fresh independent assessment.

## 9. Template engine and live preview

Rezi documents template switching, design adjustments and section reordering in its preview workflow [4]. Its API allows the template choice to be associated with a stored resume [3]. The underlying rendering engine is unknown.

Proposed template configuration:

```json
{"templateId":"standard","version":1,"pageSize":"A4","fontFamily":"Noto Sans","fontSizePt":10,"marginPt":36,"sectionGapPt":8,"columns":1}
```

A renderer consumes structured content and design configuration. Layout calculates wrapping, pagination, section positions and page boundaries. Live preview should debounce rendering, preserve scroll position and report overflow. Auto-fit may adjust within approved bounds; do not silently delete content or shrink text to unreadable sizes. Template changes should not rewrite career facts.

Potential technologies: React PDF Renderer (subject to shaping and pagination tests), PDF.js preview, Noto fonts with verified licences, separate DOCX generation using `docx`. If complex scripts fail, evaluate another renderer rather than silently transliterating. Exact preview/export parity requires tests.

## 10. Final review, sharing and export

Rezi's final review documentation describes score feedback, keyword targeting, document preview and sharing. Its download guide documents PDF, editable DOCX and Google Drive output, with account authorization for Drive [2,10].

Proposed Resume Studio final export pipeline:

1. Authenticate and verify active entitlement.
2. Resolve current revision and confirm no unresolved factual or sync conflicts.
3. Generate the requested format on the backend from approved structured content.
4. Independently parse the generated file and compare essential fields, reading order and document integrity.
5. Perform bounded technical repair only if it preserves approved content and visual intent; ask for approval for material changes.
6. Bind the artifact to account, revision, fact versions, format, template/renderer version and SHA-256 digest.
7. Recheck authorization and current facts immediately before delivery. Reject stale artifacts.
8. Stream the private file and record an idempotent delivery event.

Use Fastify, private Cloudflare R2 storage, Node crypto, Neon PostgreSQL and optional Inngest jobs. Test PDF and DOCX independently across languages, mixed writing directions, fonts, links, page breaks and extraction. This validation pipeline is a proposed differentiator; Rezi's internal final-file validation is not established.

## 11. Public Rezi API evidence

| Public operation | Documented contract |
|---|---|
| Create resume | POST /v1/rezi-api/resumes; structured resume and template; returns stored ID [3] |
| Score resume | POST /v1/rezi-api/resumes/{id}/score; overall and category scores plus checks [9] |

The creation documentation also references parsing, updating and exporting stored resumes. These references support a conceptual parse -> store -> score -> export pipeline, but do not prove that the consumer application uses the same endpoints internally. Do not copy private APIs or assume access to proprietary models.

## 12. Proposed implementation stack (not Rezi's verified stack)

| Component | Resume Studio technology |
|---|---|
| Marketing / app | Astro / Vite + React |
| Editor and state | Tiptap / Zustand |
| API | Fastify, oRPC, Zod |
| Database | Neon PostgreSQL, Drizzle |
| Local recovery | IndexedDB |
| AI gateway / agent | Vercel AI SDK / Mastra |
| ATS | Custom TypeScript rules and NLP |
| PDF | React PDF Renderer candidate, PDF.js extraction |
| DOCX | docx and Mammoth candidates |
| Storage | Cloudflare R2 |
| Background work | Inngest |
| Rate limiting | Upstash Redis |
| Authentication | Clerk |
| Payments | Dodo Payments, subject to live verification |
| Monitoring | Sentry, Langfuse, PostHog |
| Repository / CI | pnpm, Turborepo, GitHub Actions |

## 13. Cost and reliability principles

- Run rule checks locally for immediate feedback and authoritatively on the backend for final output.
- Cache only validated results with account, revision, prompt and model version boundaries.
- Use small eligible models for bounded writing tasks; reserve agent loops for complex tasks.
- Do not call an LLM on each keystroke or regenerate whole documents for local edits.
- Use durable usage accounting and enforce hard budgets before external calls.
- Require approved AI data handling, candidate opt-in and minimum necessary context; avoid raw resume content in telemetry.
- Benchmark import accuracy, claim preservation, scoring agreement, rendering parity, latency and full-quota costs before release.

## 14. Official sources

1. [Create Resume](https://www.rezi.ai/rezi-docs/create-resume)
2. [Finish Up & Preview](https://www.rezi.ai/rezi-docs/the-finish-up-tab)
3. [Create Resume API](https://www.rezi.ai/api/docs/create-resume)
4. [Experience Section and AI Writing](https://www.rezi.ai/rezi-docs/the-resume-experience-section-best-practices)
5. [AI Resume Agent Guide](https://www.rezi.ai/rezi-docs/ai-resume-agent)
6. [AI Resume Agent Product Page](https://www.rezi.ai/tools/ai-resume-agent)
7. [AI Keyword Targeting](https://www.rezi.ai/rezi-docs/ai-keyword-targeting-explained)
8. [Resume Checker and Detailed Scoring FAQ](https://www.rezi.ai/tools/resume-checker)
9. [Score Resume API](https://www.rezi.ai/api/docs/score-resume)
10. [Download Resume](https://www.rezi.ai/rezi-docs/download-resume)

Research limitations: Public documentation describes product behavior and API contracts, not the private implementation. All suggested libraries, data models, prompts, agent tools and validation designs require engineering verification. No claims are made about Rezi's exact model provider, framework, database or rendering technology.
