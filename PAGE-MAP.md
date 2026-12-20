# Resume Studio SaaS page map

The first paid release covers the public site, candidate workspace, and restricted operator controls. The V1.0 specs are approved and the readiness audit cleared local implementation. Checkout and production release have separate approval gates. Paths marked **proposed** are routing choices for specified screens. [PRD screen inventory](PRD.md#4-flows-and-screen-specifications) · [Approval checkpoint](PRD.md#open-questions) · [SaaS specification index](README.md#saas-specification-index)

**First export** · Home → Free PDF check → Available results. Visitors who choose **Edit this resume** proceed to import review with an active pass, or through pricing, sign-in, eligibility, and verified checkout first. Candidates can also explore the demo from Home and start from the Draft Library after gaining access. From import review or the library, continue to the editor, ATS findings, and a validated PDF or DOCX download. [Approved public design](design.md#public-experience-and-candidate-journeys) · [Checker handoff](design.md#checker-results-checkout-and-funnel-measurement)

**Return and recovery** · Sign in → Draft Library → Continue editing with an active pass, or open read-only recovery after expiry → Back up data, buy a new pass when eligible, or delete the account.

## Public website

| Page and route | What the visitor can do | Source |
| --- | --- | --- |
| Home `/` | Start with **Check my PDF — Free** or choose **See the demo**. See original template previews and reach pricing or sign-in. | [RS-006](docs/specs/v1.0/RS-006.md) · [Approved homepage](design.md#approved-decisions) |
| Guided demo `/demo` | Walk through a synthetic resume, job requirement, supporting evidence, before-and-after edit, and extracted text. | [RS-006](docs/specs/v1.0/RS-006.md) |
| Free ATS checker `/tools/file-check` | Check a PDF in the browser and view available scores, extracted text, findings, and language coverage. Get guidance for unsupported, image-only, corrupt, or inconclusive inputs. Review the free assessment before choosing the optional **Edit this resume** continuation. | [RS-007](docs/specs/v1.0/RS-007.md) · [RS-010](docs/specs/v1.0/RS-010.md) · [Approved results flow](design.md#checker-results-checkout-and-funnel-measurement) |
| Pricing `/pricing` | See the one-time 30-day pass, total, currency, included usage, expiry, refunds, and recovery terms. See active-pass or unavailable-market states, or join the no-charge waitlist at capacity. | [RS-005](docs/specs/v1.0/RS-005.md) · [RS-006](docs/specs/v1.0/RS-006.md) · [RS-022](docs/specs/v1.0/RS-022.md) |
| Role example `/examples/:role` | View an original example on each published role page. The expanded editorial library is planned for V1.1. | [PRD routes](PRD.md#4-flows-and-screen-specifications) · [RS-006](docs/specs/v1.0/RS-006.md) · [RS-027](V1.1.md#rs-027) |
| Help `/help` | Find guidance and contact support for checker, export, billing, access, or privacy problems. The signed-in intake can include a redacted trace code and candidate-reviewed attachments. | [RS-004](docs/specs/v1.0/RS-004.md) |
| Privacy `/privacy` | Read current privacy and applicable processor notices and find the rights and contact paths. | [RS-004](docs/specs/v1.0/RS-004.md) |
| Terms `/terms` | Read published terms and reach the applicable pass and refund terms from pricing. | [PRD policy requirements](PRD.md#11-privacy-security-and-compliance-requirements) · [RS-005](docs/specs/v1.0/RS-005.md) |

## Identity and purchase

| Page or step | What the candidate can do | Source |
| --- | --- | --- |
| Sign in, sign up, and account recovery · Clerk entry | Verify identity, recover access, or resume a signed-out journey. Market and age checks gate access and payment. Guardian permission applies only to qualified markets and audiences. | [RS-002](docs/specs/v1.0/RS-002.md) |
| Hosted checkout · Dodo Payments | Pay for the pinned offer after the server checks eligibility and admission capacity. | [RS-005](docs/specs/v1.0/RS-005.md) · [RS-022](docs/specs/v1.0/RS-022.md) |
| Checkout status `/app/checkout/status` **proposed** | See Pending, Active, Failed, or Timed out. Recheck or follow the safe retry and receipt paths. Verified activation returns the candidate to the library or to import review for a checker-originated purchase. | [PRD checkout states](PRD.md#4-flows-and-screen-specifications) · [RS-005](docs/specs/v1.0/RS-005.md) · [RS-010](docs/specs/v1.0/RS-010.md) |

## Candidate workspace

| Page and route | What the candidate can do | Source |
| --- | --- | --- |
| Draft Library `/app` | Open base resumes and role copies. Start blank, import, select public GitHub projects, or restore a ZIP. Offer eligible prototype migration at first sign-in. See empty, sync, conflict, and restore states. After expiry, open synced resumes, history, and facts in read-only recovery while eligible. | [RS-008](docs/specs/v1.0/RS-008.md) · [RS-018](docs/specs/v1.0/RS-018.md) · [RS-019](docs/specs/v1.0/RS-019.md) |
| Import review `/app/resumes/import` **proposed** | Import a text PDF, DOCX, or pasted text. Compare the source with mapped fields, resolve uncertainty, and confirm the new draft. Re-select the original PDF if the checker session is gone. On extraction failure, retry or use paste or manual entry under the same pass. | [RS-010](docs/specs/v1.0/RS-010.md) |
| Resume editor `/app/resumes/:id` | Edit sections and layout, choose a template, preview, and compare or restore a saved version. In the editor, confirm or retract career facts, review selected public GitHub evidence for Projects, and accept or reject AI proposals. Continue manual editing if AI is unavailable. | [RS-008](docs/specs/v1.0/RS-008.md) · [RS-009](docs/specs/v1.0/RS-009.md) · [RS-011](docs/specs/v1.0/RS-011.md) · [RS-013](docs/specs/v1.0/RS-013.md) · [RS-015](docs/specs/v1.0/RS-015.md) · [RS-016](docs/specs/v1.0/RS-016.md) |
| Target and evidence `/app/resumes/:id/target` | Paste, review, and revise a posting. Create an independent role copy. Inspect requirements, source text, confirmed evidence, gaps, and job match. | [RS-011](docs/specs/v1.0/RS-011.md) · [RS-012](docs/specs/v1.0/RS-012.md) |
| Paid ATS findings `/app/resumes/:id/review` | See document deductions and blockers, plus the separate job match when applicable. Jump to the affected editor field or preview, fix it, and return. Explain unavailable scores and show independently supported results. | [RS-014](docs/specs/v1.0/RS-014.md) |
| Final review and export `/app/resumes/:id/export` | Preview PDF and DOCX, check extracted text or structure, request validation by format, edit the filename, and download current passing files. See Pending, Validating, Passed, Failed, or Revalidation Required for each format. | [RS-017](docs/specs/v1.0/RS-017.md) |
| Account settings `/app/settings/account` | Manage the signed-in account and reach Clerk account controls and sign-out. | [RS-002](docs/specs/v1.0/RS-002.md) · [PRD settings](PRD.md#4-flows-and-screen-specifications) |
| Billing settings `/app/settings/billing` | See pass status, expiry, allowances and receipts. Reach refund help or buy a new pass once eligible. | [RS-005](docs/specs/v1.0/RS-005.md) · [RS-013](docs/specs/v1.0/RS-013.md) |
| Privacy and data settings `/app/settings/privacy` | Review or withdraw consent, manage local data, download a portable backup, see scheduled deletion during recovery, or reauthenticate and confirm account deletion. | [RS-004](docs/specs/v1.0/RS-004.md) · [RS-018](docs/specs/v1.0/RS-018.md) · [RS-019](docs/specs/v1.0/RS-019.md) |

**Library restore** · Open the ZIP review from the library, check limits and eligible contents, confirm, and optionally request the terminal email. Return to the library on any authenticated device for Queued, Restoring, Completed, or Failed. [RS-019](docs/specs/v1.0/RS-019.md)

**Shared route states** · Cover loading, empty, offline or unsynced, degraded service, session expiry, unavailable access, and missing pages. Offer a safe return path. Keep candidate and operator pages out of the public sitemap and search indexing. English ATS scoring and AI writing use qualified profiles. Supported document languages and export validation have their own coverage. [PRD flows and states](PRD.md#4-flows-and-screen-specifications) · [RS-003](docs/specs/v1.0/RS-003.md) · [RS-017](docs/specs/v1.0/RS-017.md)

## Restricted operator workspace

| Screen or workflow | What authorized staff can do | Source |
| --- | --- | --- |
| Runtime settings `/ops/settings` **proposed** | Draft and validate typed settings, inspect affected capabilities, publish, review history, and roll back eligible versions. | [RS-003](docs/specs/v1.0/RS-003.md) |
| Release controls `/ops/release` **proposed** | Review release evidence and stage capacity, record owner approval, and manage emergency pauses and critical resumption under the applicable authority. | [RS-022](docs/specs/v1.0/RS-022.md) |
| Access and governance `/ops/access` **proposed** | Assign scoped roles to verified internal accounts and record the designation or audited transfer of the single release owner. | [RS-002](docs/specs/v1.0/RS-002.md) · [RS-022](docs/specs/v1.0/RS-022.md#founder-permissions-and-accountable-release-owner) |
| Billing and support operations · restricted workflow | Reconcile payments and refunds with the originating merchant, run the approved seller transition, triage redacted diagnostics and reviewed attachments, and handle rights requests. Tool and screen placement remains a delivery detail. | [RS-004](docs/specs/v1.0/RS-004.md) · [RS-005](docs/specs/v1.0/RS-005.md) · [Commercial operations](COMMERCIAL-SAAS-INDEX.md#part-h-run-the-service) |

Foundation, background jobs, incident response, disaster recovery, and product measurement are covered by platform, provider, and staff workflows. Receipts, applicable recovery reminders, and opt-in restore results also reach candidates by email. [RS-001](docs/specs/v1.0/RS-001.md) · [RS-020](docs/specs/v1.0/RS-020.md) · [RS-021](docs/specs/v1.0/RS-021.md) · [Commercial SaaS index](COMMERCIAL-SAAS-INDEX.md)

## Deferred page areas

| Release | Candidate or operator surfaces to revisit when that release is scoped |
| --- | --- |
| [V1.1](V1.1.md) | Expanded public examples and acquisition tools, enhanced evidence and comparison views, DOCX and role diagnostics, and text interview practice. |
| [V1.2](V1.2.md) | Application tracker `/app/applications`, application preparation `/app/applications/:id/prep`, cover-letter and application-pack review, and employer-site handoff. |
| [V1.3](V1.3.md) | Live job discovery and job details, verified recruiting contacts, and candidate-sent outreach. |
| [V2.0](V2.0.md) | Institutional sponsorship dashboard, candidate invitation redemption, opt-in background application preparation, and candidate-approved submission with receipts. |
| [Future](FUTURE.md) | Potential chat onboarding, sharing and portfolio, voice or video practice, locale packs, coach workspaces, integration settings, public tools, job alerts, and other research candidates. |
