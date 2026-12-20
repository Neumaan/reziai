# Resume Studio progress update

**13 December 2026 · V1.0 scope updated 14 December 2026**

I built a browser-based resume editor prototype and defined the scope and release requirements for Resume Studio’s first paid release. Resume Studio is a responsive web product for creating and tailoring resumes, checking their readability and fit for a job, and managing applications. The project is at the prototype and product design stage. The hosted production system is the next build milestone.

## Spec index

The [master specification index](SPEC-INDEX.md) links the release documents and V1.0 specs. The [historical topic index](SPEC-INDEX-HISTORY.md) records the original interview order.

## What I built

- A structured editor that starts from a sample resume or a blank draft. It supports section reordering, undo and redo, local autosave, and named versions that can be restored.
- Resume templates with live PDF preview, A4 and US Letter page sizes, one-page fitting, and PDF and editable DOCX downloads. The prototype can extract text from the rendered PDF so a candidate can inspect the text and section order that survived export.
- A job-tailoring workflow that compares a pasted job description with the resume, surfaces relevant and missing skills, and lets the candidate record facts to support suggested edits. The candidate reviews and applies each suggestion.

## What I defined for the paid product

- **One responsive web app.** The same product will support desktop, tablet, and mobile browsers. Native apps and the browser extension are deferred. Candidates will be able to edit resumes, use AI assistance, review ATS feedback, and download validated documents through the web app.
- **Candidate-owned data.** The production design covers cloud sync, version history, reusable confirmed career facts, account deletion, and backup and recovery. AI-generated claims require candidate confirmation where the proposed wording changes what the candidate claims to have done.
- **Job-specific tailoring and project evidence.** V1.0 takes candidate-pasted job descriptions and analyzes selected public GitHub projects. Candidates review and confirm supporting facts before applying AI-proposed resume changes.
- **One-time 30-day access.** V1.0 sells individual passes with one active pass per candidate.
- **Subsequent versions.** Text-based mock interviews, live job discovery, recruiter outreach, institutional sponsorship, and direct Auto Apply open after their respective acceptance checks.

## Research and release planning completed

- Reviewed competitor workflows and customer feedback, and documented requirements for job data permissions and payment-provider eligibility.
- Documented the hosted architecture, including a dedicated private production repository, account-owned cloud data, provider-independent billing, and server-side PDF and DOCX generation and validation.
- Defined the launch gates. Numerical ATS scoring must pass independent review of 60 locked cases before any paid sales open. Exports must pass multilingual checks, and a pass must meet a 75% contribution margin at full quota. The rollout requires human approval, seven days of incident coverage, and tested safety pauses. The proposed first-week sales ceiling is 100 passes, with each stage opening after a stability review.

## What comes next

Finalize the product spec and dependency-ordered implementation tickets, establish the production repository, and build the hosted workflows. Before taking payments, verify approved AI providers, GitHub project analysis, the independent ATS results, multilingual exports, and recovery and incident procedures. Dodo Payments is the primary provider, subject to verifying the India-based seller’s registration, live checkout and refunds, and settlement into the designated Indian bank account.

Candidate pricing, included quotas, refund terms, and the delivery estimate are open. A public launch date has yet to be set.
