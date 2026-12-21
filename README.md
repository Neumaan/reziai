# Resume Studio

Resume Studio is a resume-building SaaS. The V1.0 journey starts with a free, browser-local ATS check of a PDF. A one-time 30-day pass unlocks private drafts, job tailoring, evidence-backed writing assistance, and validated PDF and editable DOCX downloads. [Product requirements](PRD.md) · [V1.0 release](V1.0.md)

## Start here

| If you need | Read |
| --- | --- |
| Commercial and product coverage | [SaaS specification index by topic](#saas-specification-index) · [Commercial gaps](COMMERCIAL-SAAS-INDEX.md#commercial-gaps-to-carry-into-delivery) |
| Approved specifications and dependencies | [22 V1.0 specifications by name](SPEC-INDEX.md#v10-specifications) · [Dependency order](V1.0.md#v10-review-order) · [Release roadmap](SPEC-INDEX.md#releases) |
| Pages, journeys, and approved interactions | [SaaS page map](PAGE-MAP.md) · [Candidate and operator workflows](workflows.md) · [Approved frontend design](design.md#approved-decisions) |
| Production architecture and configuration requirements | [Production architecture](REZI-ARCHITECTURE.md#production-stack) · [RS-003 shared configuration](docs/specs/v1.0/RS-003.md) · [Configuration coverage matrix](docs/v1.0/CONFIGURATION-COVERAGE.md#coverage-matrix) |
| What to build and how to verify it | [Execution plan](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Implementation tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md#tickets) · [Definition of done](EXECUTION-PLAN.md#definition-of-done) |
| Approval, delivery progress, and launch evidence | [PRD approval checkpoint](PRD.md#open-questions) · [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |

**Current state.** The owner approved all 22 V1.0 specs and cleared local implementation after the readiness audit. The local foundation (`RS-001`), server-verified identity (`RS-002` Topic 8.1), governed PostgreSQL settings publication and outbox refresh (`RS-003` Topic 4.3), restricted governance (`RS-022` Topic 7.4), and bounded privacy controls (`RS-004` Topic 15.1) have recorded local verification. On **21 December 2026**, the product owner granted explicit implementation approval for the revised final bounded RS-002 Topic 8.1 published market/adult eligibility specification and checkpoints (`8.1.1`–`8.1.5`, `#190`–`#194`), including the six technical review resolutions and all seven mandatory lifecycle and recovery acceptance scenarios; sequential implementation proceeds from `8.1.1` before RS-005, with no code or evidence added prior to implementation start ([approval status](docs/v1.0/IMPLEMENTATION-READINESS.md#eligibility-specification-pending-approval)). The specification defines market-scoped policy versions and per-market qualification bindings, immutable publication provenance separated from current market authority, rollback non-revival preserving unrelated markets, qualification outage-versus-invalidation behavior, policy-independent candidate self-revocation in eligible/stale-policy/policy-unavailable states, policy-scope market semantics with a reviewed 64-entry bound/expansion path and seven lifecycle/recovery acceptance scenarios. It preserves global-first, configuration-driven behavior without India-first or country-specific architectural restrictions, approves no initial production market (local verification uses synthetic multi-market fixtures), preserves privacy/deletion/authorized recovery access, and keeps market-specific production qualification external. Hosted environment bindings, hosted identity/cache qualification, legal copy, remaining `RS-004` support/rights scope, and `RS-005`–`RS-021` remain due. Checkout and production release each require separate approval. [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [Readiness evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-foundation-evidence) · [Approval checkpoint](PRD.md#open-questions)

## SaaS specification index

Browse 25 sections in 11 parts, with numbered topics, accountable owners, source specifications and follow-up work. [Detailed commercial SaaS index](COMMERCIAL-SAAS-INDEX.md) · [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist)

| Part | What it covers |
| --- | --- |
| [Part A. Decide and set up the business](COMMERCIAL-SAAS-INDEX.md#part-a-decide-and-set-up-the-business) | Release boundaries, pilot positioning, seller setup, tax and customer policies |
| [Part B. Build the platform](COMMERCIAL-SAAS-INDEX.md#part-b-build-the-platform) | Workspace layout, runtime configuration, environments, engineering workflow and release engineering |
| [Part C. Define the data, APIs and access](COMMERCIAL-SAAS-INDEX.md#part-c-define-the-data-apis-and-access) | Tenancy, schemas, internal APIs, identity, access and candidate settings |
| [Part D. Design and build the product](COMMERCIAL-SAAS-INDEX.md#part-d-design-and-build-the-product) | Frontend design, accessibility, resume workflows, AI, rendering and export |
| [Part E. Take payment and control risk](COMMERCIAL-SAAS-INDEX.md#part-e-take-payment-and-control-risk) | Checkout, allowances, refunds, provider reliability and abuse controls |
| [Part F. Take the product to market](COMMERCIAL-SAAS-INDEX.md#part-f-take-the-product-to-market) | Public pages, the guided demo, acquisition, onboarding and lifecycle messaging |
| [Part G. Earn trust](COMMERCIAL-SAAS-INDEX.md#part-g-earn-trust) | Privacy, data governance, security operations and disclosure |
| [Part H. Run the service](COMMERCIAL-SAAS-INDEX.md#part-h-run-the-service) | Support, operator tools and customer communications |
| [Part I. Operate in production](COMMERCIAL-SAAS-INDEX.md#part-i-operate-in-production) | Hosting, observability, incident response, backups and continuity |
| [Part J. Prove it and launch](COMMERCIAL-SAAS-INDEX.md#part-j-prove-it-and-launch) | Test evidence, launch rehearsals, rollout thresholds and production readiness |
| [Part K. Measure, learn and control scope](COMMERCIAL-SAAS-INDEX.md#part-k-measure-learn-and-control-scope) | Attribution, product and finance reporting, pilot learning and release scope |

## Local development

Use the Node 22 version pinned in `.nvmrc` and the pnpm version pinned in `package.json`. The private workspace contains an Astro public shell, a React workspace shell, the Fastify API, and the preserved browser editor prototype.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm dev
```

### Browser editor prototype

`pnpm dev` starts the standalone [browser editor prototype](apps/web/prototype) on the local address Vite prints. Start with the editable example or use **Export → New blank resume**. **History** saves a named snapshot and can restore one. The current draft and snapshots live in the browser's storage. Export JSON if you want to keep a portable copy.

The hosted workspace currently responds with an unavailable page on candidate and operator routes. The [production architecture](REZI-ARCHITECTURE.md#production-stack) specifies the Clerk sign-in and paid entitlement gate and the runtime-editable catalog and AI policies. See [implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) for the verified foundation scope.

Use **History → Delete local resume data** to clear the draft, saved versions, and active editor history in this browser. Downloaded files are yours to manage. The browser prototype stores its draft in site storage and has no hosted account.

**Preview** renders the downloadable PDF in the browser. **Extracted text** reads that rendered PDF and reports the section order it detects. **Fit to one page** tries smaller fonts, margins, and spacing within limits and reports when the document still needs more than one page. Word uses native paragraphs and lists, with pagination handled by the Word viewer.

**Target a job** in the writing assistant compares the pasted posting with a starter skills dictionary. Local checks and suggestion review work with no AI configuration. On browsers with an already available on-device language model, **Review with AI** can use it. A deployed app can instead set `VITE_REZI_ASSISTANT_URL` to its authenticated same-origin gateway endpoint. The endpoint accepts a POST like this:

```json
{
  "task": "review-bullets",
  "bullets": [{ "bulletId": "id", "original": "Existing user-supplied bullet.", "facts": [] }],
  "matchedSkills": ["TypeScript"]
}
```

The response is a JSON array of `{ "bulletId": "...", "replacement": "...", "reason": "...", "factIds": [] }` objects. The editor matches each response to its source, guards against unsupported numbers and known skills, and requires the user to review and apply the suggested wording.

Each review sends up to five highlights from the selected role or project, up to three confirmed facts attached to that entry, and relevant matched skills. The posting and other resume entries stay in the editor. Repeating an identical review in the same open resume reuses validated results for up to ten minutes. Typing and preview updates make zero model requests. Configure production token budgets, routing, and provider keys in the gateway.

The editor filters known contact fields, recognizable emails, formatted phone numbers, and web links from the AI payload. Work history and evidence can still contain personal or confidential information. Use only the details needed for the review. Remote requests require a same-origin endpoint and reject redirects. Keep provider keys in server secrets. Vite embeds `VITE_*` values in the client build.

The standalone editor build emits third-party license notices at `apps/web/prototype/dist/third-party-licenses.md`. The production-facing web build emits its notices at `apps/web/dist/third-party-licenses.md`.

### Foundation smoke checks

After `pnpm build`, apply the reviewed migration to a disposable PostgreSQL 16 database and start the local API. Set `DATABASE_URL` for that database in your local shell before running these commands.

```sh
APP_ENVIRONMENT=development pnpm --filter @resume-studio/api migrate
APP_ENVIRONMENT=development PUBLIC_ORIGIN=http://localhost:8787 PORT=10000 pnpm --filter @resume-studio/api start
```

`GET http://localhost:10000/healthz` checks API liveness. `/readyz` checks the migrated database. With a separate local test database, pass its connection string as `TEST_DATABASE_URL` to `pnpm --filter @resume-studio/db test:postgres`.

Run the two built Cloudflare Workers together and open `http://localhost:8787`. The local state directory is outside build output so rebuilds can safely replace `dist`.

```sh
resume_worker_state=$(mktemp -d)
pnpm --filter @resume-studio/marketing exec wrangler dev \
  --config dist/server/wrangler.json --config ../web/wrangler.jsonc \
  --ip 127.0.0.1 --port 8787 --persist-to "$resume_worker_state"
```

Use the named Wrangler environments and approved Render bindings for deployment. Staging and production each require a qualified HTTPS `PUBLIC_ORIGIN`, an isolated database connection with `sslmode=verify-full`, and their own account and service bindings. Keep database credentials in protected provider bindings. The Workers share the public origin through the workspace service binding. See the [readiness and release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) for hosted verification.
