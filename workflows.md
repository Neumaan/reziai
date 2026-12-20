# Resume Studio workflows

Journeys 1–8 cover V1.0. Journeys 9–10 describe later versions. See [PRODUCT-INTERVIEW.md](PRODUCT-INTERVIEW.md) for scope and [REZI-ARCHITECTURE.md](REZI-ARCHITECTURE.md) for implementation and release checks. Terms such as **resume draft**, **saved version**, and **read-only recovery** follow the [glossary](GLOSSARY.md).

## 1. Sign in, buy access, and open the editor

1. The candidate views the public site and the current published plans. They can try the synthetic demo or check a PDF for free in their browser without signing in. The checker shows available technical readability and basic resume quality scores out of 100, their overall ATS assessment out of 100 when both are available, extracted text, and basic findings. Link to published language coverage. If a substantive section uses a language outside validated writing coverage, identify the section and explain why the quality and overall scores are unavailable. Keep the technical score visible when it can be assessed reliably. **Edit this resume** starts the paid import journey. Only a generic intent to continue to import travels through checkout. The original file and results stay in the browser session when available.
2. The candidate signs in. Apply the eligibility and guardian permission flow required for their launch market before enabling the relevant account and payment actions.
3. The candidate selects a plan. If their current pass is active, show its expiration date in their local timezone and open checkout eligibility when it expires. The server resolves the plan and price against the published catalog before starting checkout for an eligible account.
4. A verified payment event establishes the paid entitlement. If the candidate returns before verification completes, show a pending state and let them recheck.
5. After the server verifies payment and activates the 30-day pass, a candidate who chose **Edit this resume** goes straight to import review. Other entitled candidates can open a saved resume draft, start blank, import a resume, or start from public GitHub projects.

## 2. Start blank or import a resume

1. For a blank resume, the candidate enters their contact details and adds relevant sections. Education, projects, and work experience give candidates different starting points.
2. To import, the candidate selects a text-based PDF or DOCX, or pastes resume text. In the checker handoff, reuse the original PDF automatically if it is still in the browser session and show any available checker findings for it. If the PDF is no longer available, prompt the candidate to select it again. The browser checks the input, extracts readable text, and maps it into editable fields.
3. Show the source text and fields that need review. The candidate corrects names, dates, role boundaries, or other uncertain fields before confirming the draft.
4. If extraction fails or the PDF contains only an image, explain the problem and offer pasted text or manual entry. Retry and fallback use the same active pass without another charge.
5. To start from GitHub, the candidate selects relevant public projects and reviews the [analysis and evidence](#analyze-a-github-project). They confirm their contributions and use the shared editor to review and approve proposed project entries. A job posting is optional on every creation path.

## 3. Edit, save, and restore a version

1. The candidate edits structured sections, changes their order, and adjusts the template, typography, margins, spacing, or paper size. The preview reflects the current draft.
2. On a phone or tablet, the candidate uses touch-friendly editing controls. Larger screens provide more space for advanced layout adjustments and document preview.
3. The browser autosaves to the account-scoped cache and syncs with the hosted account. Show pending edits and report storage or sync failures. Undo and redo cover recent changes.
4. The candidate can save a named version before changing their wording or layout. Restoring a saved version makes its content the current draft.
5. The candidate can sign in through another supported browser and continue from the latest synced revision. Pending offline edits sync when the original browser reconnects. The candidate resolves overlapping changes when needed.
6. A candidate with an active pass can choose **Restore backup** from the draft library. Show supported ZIP limits and measured typical restore times by archive size. After the full upload passes preliminary checks, preview the eligible records and attachments for the candidate to confirm. Offer **Email me when this restore finishes** unchecked by default for this restore. Before the server accepts confirmation, a disconnected candidate can safely resume or retry the upload or confirmation.
7. After durable acceptance, the restore continues in the background. The candidate can return on any authenticated device to see **Queued**, **Restoring**, **Completed**, or **Failed**, along with progress and a summary of restored records on success. If the confirmation response was lost, a retry recovers the same attempt. On failure show the issue and a safe next step while preserving existing work. Send one generic email with a sign-in link after success or terminal failure only if the candidate opted in. The Draft Library shows the outcome even if email delivery fails. An accepted account deletion request stops restore processing. [Portable backup requirements](PRD.md#portable-backup-restoration)

## 4. Compare with a job and add evidence

1. The candidate pastes a job posting and opens the paid job match view. It shows the job match score out of 100 separately from document assessment, plus each requirement, corresponding resume wording, and whether the evidence is present, related, ambiguous, or missing. If essential inputs cannot be assessed reliably, explain why the match score is unavailable.
2. When useful evidence is missing, ask a focused question about work the candidate has actually done. The candidate can describe their contribution, the tools they used, or the outcome.
3. Save evidence after the candidate confirms it. Show which facts are available for a proposal and which details already appear in the resume.
4. Update the comparison locally as the candidate edits. The candidate can continue directly to export or request AI review.

### Analyze a GitHub project

1. The candidate supplies a public GitHub profile or repository URL and selects eligible projects. Analyze each selected repository within read-only limits using available documentation, dependencies, relevant source files, architecture, implemented features, and attributable contribution history. Manual evidence entry remains available if analysis is unavailable.
2. Show source references for both repository capabilities and attributable activity. For team work, ask a focused question such as which part the candidate implemented. Treat repository capabilities as project context. The candidate separately confirms any new factual claims about their own work, including outcomes or metrics they can substantiate.
3. Preview a **Projects** entry with supported technologies, features, confirmed contributions, and available project links. The candidate approves the entry in the shared editor. Apply changes only to **Projects**, whether they are starting a draft or adding to an existing one.
4. Save confirmed facts with their sources in the shared career facts repository. The candidate can later ask the in-editor assistant to use those facts in a summary, skill suggestion, or tailored edit. Those changes follow the normal proposal and approval flow.

## 5. Review AI proposals

1. In the editor, the candidate chooses an individual AI action or submits a message to the conversational assistant. They can work through a new draft, draft or rewrite bullets, generate a summary, tailor a role copy, ask for specific edits, or request an explanation of ATS findings. Scope each request to the selected draft revision and use the minimum context it requires.
2. Both entry points use the same gateway, resume schema, and confirmed facts. The gateway verifies the paid entitlement and applicable limits and applies the [AI request policy](REZI-ARCHITECTURE.md#request-flow). When the candidate requests edits, it returns structured proposals with supporting evidence. ATS explanations reference the current assessment.
3. Show original and proposed wording with its sources. When a material fact is missing, ask a focused question and keep the gap visible. The candidate separately confirms any new or strengthened fact, then decides whether to apply the wording. Refresh proposals when the draft or facts have changed.
4. Commit approved edits against the current synced revision and fact versions, then refresh the preview, findings, and job coverage. The candidate can undo an approved edit or recover a saved version. If AI is unavailable or the allowance is exhausted, show the request status and keep manual editing, local checks, and export available to the entitled candidate.

See the [AI workflow and selected stack](REZI-ARCHITECTURE.md#resume-writing-and-tailoring).

## 6. Check readability and export

1. The candidate inspects the current PDF preview and extracted text. The paid document assessment updates as the candidate edits and explains each deduction. Its readability breakdown describes how the app reads the document. The separate job match assessment reports coverage of the selected posting’s requirements.
2. The findings report lists export blockers first. For each actionable finding with a reliable target, the candidate can open and focus its field, bullet, section, formatting control, or preview page. When there is no exact target, show a concrete next step. The candidate can fix it manually or request contextual AI assistance, review and approve suggested edits, then return to the updated report. They can also request one-page fitting or keep a multi-page layout.
3. Final review shows the selected resume, filename, and independent validation status, ATS assessment, and issues for PDF and editable DOCX. Select **Validate PDF**, **Validate DOCX**, or **Validate Both** where offered. An unrequested format with no previous result stays **Pending**. The backend reuses a current passing file or shares an existing attempt for the same inputs. Otherwise, it independently generates and validates the requested format using deterministic checks with zero LLM calls.
4. Use the suggested download filename or edit it in final review. The server sanitizes it and keeps the correct `.pdf` or `.docx` extension. Download a **Passed** format after the backend rechecks authorization, artifact validity, and current inputs and versions. A filename-only edit keeps the same validated bytes, integrity hash, and ATS assessment and uses zero additional export credits or AI calls. If a format fails, explain the issue and next action. Keep the other current passing format available when its own checks and the shared download checks pass.
5. After a change that affects the document or its validation requirements, display **Revalidation Required** for the affected results and disable those downloads. The candidate requests validation again for each affected format they want to download.

Candidates can edit and export in supported document languages even when a numerical score is unavailable because of scoring language coverage. Artifact validation still applies to each download.

## 7. Recover or delete data after paid access ends

1. The candidate signs in to access **read-only recovery** for 12 months after the last paid pass expires. Show their synced resumes, saved versions, confirmed facts, and the scheduled deletion date.
2. The candidate can download a portable data backup or confirm deletion. Account deletion uses the authenticated deletion process described in the architecture. New PDF and DOCX exports require an active pass.

## 8. Publish product settings

[RS-003](docs/specs/v1.0/RS-003.md) owns the configuration publication and rollback contract for this operator journey.

Use the restricted [seller change](docs/specs/v1.0/RS-005.md#decision-and-validation) and [release ownership](docs/specs/v1.0/RS-022.md#founder-permissions-and-accountable-release-owner) operations for changes to those records.

1. An authorized operator edits a draft of the catalog, AI limits or modes, locale settings, content, or feature availability.
2. Validate the new settings against supported capabilities, then publish a version with an audit record.
3. Refresh affected public and private caches. Verify that public pricing, checkout, editor capabilities, and API enforcement use the published policy. Preserve existing purchase terms. Verify that upcoming capabilities stay unavailable and absent from the current offer.
4. Roll back to a previous validated version if the change needs to be withdrawn.

## 9. Apply through the employer's website · Later version

1. From a saved job, the candidate reviews the exact application package, including the destination, resume revision, cover letter, screening answers, and attachments.
2. The candidate downloads the validated documents and copies any approved screening answers they need.
3. The candidate opens the employer's application page and completes and submits the application there.
4. The candidate returns to Resume Studio and records the outcome in the application tracker.

## 10. Sponsor and redeem institutional passes · Later version

1. An authorized institutional administrator buys standard 30-day passes in bulk from the web dashboard. Verified payment increases the institution’s available inventory once.
2. The administrator invites candidates individually or uploads a CSV of recipients. Validate the recipient data and available inventory before allocating passes. The dashboard shows purchased, allocated, available, and redeemed counts, aggregate redemption statistics, and the institution’s billing records.
3. The administrator can revoke an unused invitation and allocate the recovered pass to another candidate.
4. The invited candidate signs in to their personal account and verifies the intended recipient identity. If they already have an active pass, show its expiry, the earliest eligible redemption, and the invitation expiry in their local timezone. Keep the invitation unused during the wait. If it expires before they can redeem it, explain why and offer a way to request a replacement from the sponsor.
5. Successful redemption starts a full 30-day pass with its own quota and permanently consumes the institutional allocation.
6. The candidate uses the standard Resume Studio workflows in their account. Staff use the dashboard for sponsorship administration and aggregate redemption reporting.
