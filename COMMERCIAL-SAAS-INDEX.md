# Resume Studio commercial SaaS specification index

Use this index to find the specifications, deliverables and evidence for building, selling, operating and supporting Resume Studio. It covers the browser-local ATS checker, one-time 30-day candidate pass, private drafts, evidence-backed editing and validated exports. [Browse by area](README.md#saas-specification-index) · [Find a V1.0 spec by name](SPEC-INDEX.md#v10-specifications) · [Page map](PAGE-MAP.md) · [Glossary](GLOSSARY.md)

The [22 approved V1.0 product specs](V1.0.md#v10-review-order) define product behavior. The [approved frontend design](design.md) records the interface decisions and verification plan. A new product capability requires its own release decision. See the [release index](SPEC-INDEX.md#releases) for deferred scope.

The readiness audit cleared local implementation. Track the verified local foundation, identity database prerequisite, and startup configuration adapter in the implementation progress record. Checkout and production release require separate approvals. [Approval checkpoint](PRD.md#open-questions) · [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist)

## How to read this index

Each topic name links to its record. The [server-verified identity slice in Topic 8.1](docs/specs/commercial/part-c/08/8.1.md) is implemented and locally verified, with [hosted verification pending](docs/v1.0/IMPLEMENTATION-READINESS.md#hosted-identity-verification-pending). See the [incremental delivery workflow](docs/specs/commercial/README.md) for approval and verification steps and the [generated frontend assessment](docs/specs/commercial/FRONTEND-REFERENCE.md) for screen and component mappings to existing tickets.

Sections follow delivery order. Part A decides and sets up the business. Parts B to E build the platform and product. Parts F to I open the business to customers and run it. Parts J and K prove readiness, launch and learn. Within each section, rows follow dependency order.

Each row has an ID, an owner and a coverage status. The owner is one of the 22 approved product specs or one of the 12 [operating work packages](#operating-work-packages). Deferred topics refer to their later release. Work packages cover commercial, legal, operational and engineering workflow deliverables. The [workload view](#workload-by-owner) counts the rows under their current owners.

| Coverage | Meaning |
| --- | --- |
| **Specified** | An existing document defines the expected V1.0 behavior and acceptance path. Implementation or production evidence may still be due. |
| **Partial** | An existing source covers part of the topic. The scope column identifies the detail or artifact still due. |
| **To specify** | The repository has no usable specification or operating procedure for the topic. Determine what the existing V1.0 scope needs before creating work. |
| **Deferred** | A later release or product decision owns the capability. |

For commercial and operating gaps, add the missing artifact or evidence to the owning [implementation ticket](docs/v1.0/IMPLEMENTATION-TICKETS.md) or [release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist). Keep policy, limits, roles and approved offers under [RS-003](docs/specs/v1.0/RS-003.md). The feature specs, runbooks and evidence records own the details they cover.

Use the approved [V1.0 specs](V1.0.md#v10-review-order), [shared configuration contract](docs/specs/v1.0/RS-003.md) and [PRD approval checkpoint](PRD.md#open-questions) for implementation. Proposed additions in the scope column require separate approval before implementation. [RS-005](docs/specs/v1.0/RS-005.md) remains accountable for checkout, provider events, seller cutover and settlement. The [RS-005B split](#decision-needed-to-split-rs-005) remains a proposal.

## Part A. Decide and set up the business

### 1. Product strategy and commercial foundations

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-1-1"></a>1.1 | [Product definition and release boundaries](docs/specs/commercial/part-a/01/1.1.md) | Maintain the one-time candidate pass, core candidate journey, product claims, release boundaries and decision history. | RS-022 | **Specified** · [Product goals and audiences](PRD.md#1-vision-mission-and-positioning) · [V1.0](V1.0.md) |
| <a id="topic-1-2"></a>1.2 | [Customer research and positioning](docs/specs/commercial/part-a/01/1.2.md) | Maintain a concise pilot brief, target segments, willingness-to-pay evidence, comparison with existing workflows and competing tools, and approved public claims. | CW-06 | **Partial** · [Pilot discovery](PRD.md#10-go-to-market) · [Customer feedback research](research/voice-of-customer.md) |
| <a id="topic-1-3"></a>1.3 | [Pricing strategy and economics](docs/specs/commercial/part-a/01/1.3.md) | Produce the full-quota cost model from measured fees, AI, compute, exports, support and refunds. Record the approved offer, budgets, unit economics per paying candidate and economics sign-off. | CW-01 | **Partial** · [Commercial assumptions](PRD.md#9-monetization-and-regional-rails) · [Release economics](docs/specs/v1.0/RS-022.md) |
| <a id="topic-1-4"></a>1.4 | [Regional pricing, discounts and promotions](docs/specs/commercial/part-a/01/1.4.md) | Qualify the display currency and tax presentation for the approved offer in each enabled market. **Proposed additions** include regional price differences beyond the approved offer, promo codes, referral credit and gifting. | RS-005 | **To specify** · Related [Commercial assumptions](PRD.md#9-monetization-and-regional-rails) · [Commercial experiments](FUTURE.md#rs-040) |
| <a id="topic-1-5"></a>1.5 | [Public claims register and substantiation](docs/specs/commercial/part-a/01/1.5.md) | List every public claim about ATS results, score meaning, "pass" language, privacy, price and outcomes. Link each to evidence, a reviewer and an expiry date. Block testimonials that are not real. | CW-06 | **To specify** · Related [Free ATS checker](docs/specs/v1.0/RS-007.md) · [Paid assessment](docs/specs/v1.0/RS-014.md) |
| <a id="topic-1-6"></a>1.6 | [Roadmap and change control](docs/specs/commercial/part-a/01/1.6.md) | Track dependencies and scope changes through the existing review and release process. | RS-022 | **Specified** · [Release index](SPEC-INDEX.md) · [Milestones](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Owner and approvals](docs/specs/v1.0/RS-022.md) |

### 2. Business, finance and tax setup

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-2-1"></a>2.1 | [Legal entity, banking, insurance and contracts](docs/specs/commercial/part-a/02/2.1.md) | Record the operating entity, business bank account, insurance cover, contractor and employee agreements with IP assignment, and who signs for the company. Keep private records in the appropriate systems. | CW-01 | **To specify** · Related [Commercial terms](PRD.md#9-monetization-and-regional-rails) |
| <a id="topic-2-2"></a>2.2 | [Seller, selling markets and provider accounts](docs/specs/commercial/part-a/02/2.2.md) | Record the chosen verified seller, qualified markets, provider and settlement evidence, and the accountable finance and support roles. | RS-005 | **Partial** · [Seller decision](docs/specs/v1.0/RS-005.md#decision-and-validation) · [Market eligibility](docs/specs/v1.0/RS-002.md) |
| <a id="topic-2-3"></a>2.3 | [Tax registration and collection responsibility](docs/specs/commercial/part-a/02/2.3.md) | For each enabled market, decide who registers for and collects VAT, GST or sales tax, whether the merchant or the seller is liable, and what the tax invoice must show. Record the reviewer. | CW-01 | **To specify** · Related [Commercial terms](PRD.md#9-monetization-and-regional-rails) · [Settlement records](EXECUTION-PLAN.md#hosted-identity-settings-and-billing) |
| <a id="topic-2-4"></a>2.4 | [Bookkeeping, payouts and revenue recognition](docs/specs/commercial/part-a/02/2.4.md) | Record owner, merchant and provider responsibility, payout-to-ledger evidence, refund and fee records, and the month-end close. Decide how a 30-day pass is recognized over its term. | CW-01 | **Partial** · [Commercial terms](PRD.md#9-monetization-and-regional-rails) · [Settlement records](EXECUTION-PLAN.md#hosted-identity-settings-and-billing) |
| <a id="topic-2-5"></a>2.5 | [Refund, chargeback and dispute operations](docs/specs/commercial/part-a/02/2.5.md) | Record final published terms and a runbook for refund requests, disputes, approval authority, grant changes and exceptional adjustments. Prepare evidence packs for card disputes. | CW-01 | **Partial** · [Pass and refund controls](docs/specs/v1.0/RS-005.md) · [Billing invariants](EXECUTION-PLAN.md#hosted-ai-accounting-consent-and-privacy) |

### 3. Legal, policy and market compliance

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-3-1"></a>3.1 | [Customer-facing policies and rights](docs/specs/commercial/part-a/03/3.1.md) | Prepare applicable terms, privacy and refund notices, usage and content rights disclosures, and an accessible rights and support contact. Verify publication and consistency with the offer and actual behavior. | CW-02 | **Partial** · [Privacy and support](docs/specs/v1.0/RS-004.md) · [Policy requirements](PRD.md#11-privacy-security-and-compliance-requirements) |
| <a id="topic-3-2"></a>3.2 | [Policy versioning, acceptance records and change notices](docs/specs/commercial/part-a/03/3.2.md) | Version every policy, record which version each candidate accepted at purchase, and define how material changes are announced and re-accepted. | RS-004 | **To specify** · Related [Privacy spec](docs/specs/v1.0/RS-004.md) · [Pass rules](docs/specs/v1.0/RS-005.md) |
| <a id="topic-3-3"></a>3.3 | [Market review, assessments and provider agreements](docs/specs/commercial/part-a/03/3.3.md) | Record applicability and sign-off for each enabled market, approved processors, data terms, transfers and age handling. Add privacy impact and transfer assessments and a review of AI and employment-related rules that touch resume scoring. Keep contractual evidence in protected storage. | CW-02 | **Partial** · [Market policy](docs/specs/v1.0/RS-002.md) · [Privacy and compliance](PRD.md#11-privacy-security-and-compliance-requirements) |
| <a id="topic-3-4"></a>3.4 | [Consumer-protection and digital-content rules](docs/specs/commercial/part-a/03/3.4.md) | Check withdrawal and cooling-off rules for digital content, the waiver wording at checkout, price display, minimum refund rights, unfair-terms limits and any local registration for online sellers. | CW-02 | **To specify** · Related [Pass and refund controls](docs/specs/v1.0/RS-005.md) |
| <a id="topic-3-5"></a>3.5 | [Intellectual property, content rights and acceptable use](docs/specs/commercial/part-a/03/3.5.md) | Cover the candidate content licence, ownership of AI output, licences for fonts, templates and assets, open-source licence compliance, trademark and domain clearance, acceptable-use terms and a notice and takedown process. | CW-02 | **To specify** · Related [Editor and templates](docs/specs/v1.0/RS-009.md) · [Policy requirements](PRD.md#11-privacy-security-and-compliance-requirements) |
| <a id="topic-3-6"></a>3.6 | [Vendor, domain and agreement register](docs/specs/commercial/part-a/03/3.6.md) | Keep one register of providers, data terms, renewal dates, domain and DNS ownership, account owners and credential custody. Include an exit note per vendor. | CW-02 | **To specify** · Related [Production stack](REZI-ARCHITECTURE.md#production-stack) |

## Part B. Build the platform

### 4. Platform scaffold, environments and shared foundations

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-4-1"></a>4.1 | [Repository and package layout](docs/specs/commercial/part-b/04/4.1.md) | The local monorepo, builds and package boundaries have recorded checks. Establish the dedicated private remote and hosted CI. Verify compatibility as the editor migrates. | RS-001 | **Specified** · [Production foundation](docs/specs/v1.0/RS-001.md) · [Workspace layout](EXECUTION-PLAN.md#1-proposed-repository-structure) · [Local foundation evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-foundation-evidence) |
| <a id="topic-4-2"></a>4.2 | [Hosting and environment topology](docs/specs/commercial/part-b/04/4.2.md) | Record the actual deployment, data region, bindings and owner of each V1.0 dependency. Verify independent sandbox and live environments. | RS-001 | **Specified** · [Production stack](REZI-ARCHITECTURE.md#production-stack) · [Workspace and deployables](EXECUTION-PLAN.md#1-proposed-repository-structure) |
| <a id="topic-4-3"></a>4.3 | [Shared runtime configuration and capability registry](docs/specs/commercial/part-b/04/4.3.md) | The shared contract, local PostgreSQL publication, atomic first activation, scoped settings operations, rollback, version-specific outbox delivery and versioned presentation refresh are locally verified. Hosted identity and operator qualification, hosted C6 cache delivery, seller and feature integration remain due. | RS-003 | **Specified** · [RS-003 policy interfaces](docs/specs/v1.0/RS-003.md#v10-policy-interfaces) · [Ticket breakdown](docs/v1.0/IMPLEMENTATION-TICKETS.md#rs-003-topic-43) |
| <a id="topic-4-4"></a>4.4 | [Feature flags, kill switches and staged exposure](docs/specs/commercial/part-b/04/4.4.md) | Use RS-003 and RS-022 for approved controls on released capabilities, including market controls, staged admissions and incident pauses. **Proposed rollout controls** would allow capability exposure by cohort or percentage, with ownership, expiry and audit. | RS-003 | **To specify** · Related [Safety pauses](REZI-ARCHITECTURE.md#production-safety-pauses) · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |
| <a id="topic-4-5"></a>4.5 | [Shared request and job infrastructure](docs/specs/commercial/part-b/04/4.5.md) | Settle the shared account context, error and request conventions, correlation IDs, time budgets and retry ownership across HTTP, AI and durable jobs. Add the scheduler for timed work such as expiry and reminders. | RS-001 | **Partial** · [Workspace boundaries](REZI-ARCHITECTURE.md#product-and-package-boundaries) · [Database and API contracts](EXECUTION-PLAN.md#2-database-schema) |
| <a id="topic-4-6"></a>4.6 | [Provider adapters, health and bootstrapping](docs/specs/commercial/part-b/04/4.6.md) | Record the environment matrix, credentials references, health or qualification check and degraded behavior for each V1.0 provider. | RS-001 | **Partial** · [Production stack](REZI-ARCHITECTURE.md#production-stack) · [Approved integrations](docs/v1.0/CONFIGURATION-COVERAGE.md#coverage-matrix) |
| <a id="topic-4-7"></a>4.7 | [Deployment startup and app entry points](docs/specs/commercial/part-b/04/4.7.md) | Use the verified local shell routing, API probes and startup validation. Record hosted boot order, service bindings, shutdown and readiness evidence. | CW-12 | **Partial** · [Production architecture](REZI-ARCHITECTURE.md#production-stack) · [Startup configuration](docs/specs/v1.0/RS-003.md#configuration-classes) · [Foundation smoke checks](README.md#foundation-smoke-checks) |
| <a id="topic-4-8"></a>4.8 | [First working scaffold, extension guide and engineering documentation](docs/specs/commercial/part-b/04/4.8.md) | Use the recorded local build, route and database checks. Verify staged health and a typed authenticated request when verified identity is available. Document how to add a consumer through the shared contract, and keep the decision-record process current. | CW-07 | **Partial** · [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [Delivery phases](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Cloud authority ADR](docs/adr/0001-cloud-authoritative-resume-and-fact-history.md) |

### 5. Developer experience and release engineering

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-5-1"></a>5.1 | [Clean checkout and local development](docs/specs/commercial/part-b/05/5.1.md) | Follow the pinned tool, install, prototype and foundation commands. Complete provider sandbox setup, reusable test data and reset guidance as integrations land. | CW-07 | **Partial** · [Local setup](README.md#local-development) · [Foundation smoke checks](README.md#foundation-smoke-checks) · [Production workspace](EXECUTION-PLAN.md#1-proposed-repository-structure) |
| <a id="topic-5-2"></a>5.2 | [Environment, secret and key workflow](docs/specs/commercial/part-b/05/5.2.md) | Provide non-secret examples, required settings per service, credential provisioning, rotation schedule and a secret-scan check. Record who holds each key and how it is revoked. | CW-07 | **Partial** · [RS-003 configuration classes](docs/specs/v1.0/RS-003.md#configuration-classes) · [Foundation spec](docs/specs/v1.0/RS-001.md) |
| <a id="topic-5-3"></a>5.3 | [Workspace commands and build checks](docs/specs/commercial/part-b/05/5.3.md) | Use the documented build, dev, typecheck, test, smoke and migration commands. Verify hosted CI, branch protection and required checks, and document additional engineering checks as they are adopted. | CW-07 | **Partial** · [Root scripts](package.json) · [CI recipe](.github/workflows/ci.yml) · [Definition of done](EXECUTION-PLAN.md#definition-of-done) |
| <a id="topic-5-4"></a>5.4 | [Code quality, dependencies and review](docs/specs/commercial/part-b/05/5.4.md) | Establish corresponding CI checks, review evidence, dependency, licence and supply-chain checks, and a software bill of materials in the production repository. | CW-07 | **Specified** · [Agent instructions](AGENTS.md) · [PR template](.github/pull_request_template.md) · [Configuration review](EXECUTION-PLAN.md#configuration-code-review-requirements) |
| <a id="topic-5-5"></a>5.5 | [Debugging, reproducibility and handoff](docs/specs/commercial/part-b/05/5.5.md) | Document how to trace a redacted request, failed build, queued job or payment event across services and reproduce failures locally or in staging. | CW-07 | **To specify** · Related [operator acceptance](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist) |
| <a id="topic-5-6"></a>5.6 | [Deployment, migration and rollback workflow](docs/specs/commercial/part-b/05/5.6.md) | Write staged deploy, compatibility, migration, promotion, health verification and rollback runbooks. Verify approval and configuration provenance. | CW-12 | **Partial** · [Delivery plan](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Release governance](REZI-ARCHITECTURE.md#production-release-governance) |
| <a id="topic-5-7"></a>5.7 | [Release versioning, hotfixes and change log](docs/specs/commercial/part-b/05/5.7.md) | Define release identifiers tied to policy and offer versions, freeze windows, the hotfix path and how each release is recorded for support and customers. | CW-12 | **To specify** · Related [Release governance](REZI-ARCHITECTURE.md#production-release-governance) |
| <a id="topic-5-8"></a>5.8 | [Contract compatibility and public API](docs/specs/commercial/part-b/05/5.8.md) | Add schema compatibility, permission and failure tests for the internal API. External developer access and assistant connectors are deferred. | CW-12 | **Partial** · [API operations](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Later developer API](FUTURE.md#rs-050) |

## Part C. Define the data, APIs and access

### 6. Database, storage and data contracts

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-6-1"></a>6.1 | [Authority, tenancy and stores](docs/specs/commercial/part-c/06/6.1.md) | Validate Postgres, private artifacts, browser cache, transient rate counters and durable jobs against their ownership boundaries. | RS-008 | **Specified** · [Cloud authority ADR](docs/adr/0001-cloud-authoritative-resume-and-fact-history.md) · [Production stack](REZI-ARCHITECTURE.md#production-stack) |
| <a id="topic-6-2"></a>6.2 | [Schema and relationship catalog](docs/specs/commercial/part-c/06/6.2.md) | Produce a schema catalog or diagram covering account, role, billing, catalog, resume, revision, evidence, artifact, job and audit relationships. Make cardinality and ownership testable. | CW-10 | **Partial** · [Database contracts](EXECUTION-PLAN.md#2-database-schema) · [Information model](PRD.md#6-information-model) |
| <a id="topic-6-3"></a>6.3 | [Accounts, settings and access data](docs/specs/commercial/part-c/06/6.3.md) | Build on stable account IDs and unique provider identities. Verify hosted identity, environment isolation, owner designation, versioned publications, audit and entitlement grants. | RS-002 | **Specified** · [Hosted identity, configuration and billing](EXECUTION-PLAN.md#hosted-identity-settings-and-billing) · [Initial identity migration](packages/db/migrations/0000_identity.sql) |
| <a id="topic-6-4"></a>6.4 | [Resume, evidence and artifact records](docs/specs/commercial/part-c/06/6.4.md) | Test conflicts, idempotent writes, saved revisions, pinned validation inputs and storage ownership. | RS-008 | **Specified** · [Hosted candidate data](EXECUTION-PLAN.md#hosted-candidate-data-and-browser-cache) |
| <a id="topic-6-5"></a>6.5 | [Fact history, retraction and downstream invalidation](docs/specs/commercial/part-c/06/6.5.md) | Keep confirmed facts append-only with retractions, and mark drafts, proposals and exports that depended on a retracted fact. | RS-011 | **Specified** · [Cloud authority ADR](docs/adr/0001-cloud-authoritative-resume-and-fact-history.md) · [Confirmed facts](docs/specs/v1.0/RS-011.md) |
| <a id="topic-6-6"></a>6.6 | [Billing and event integrity](docs/specs/commercial/part-c/06/6.6.md) | Verify original merchant routing, single grants, coherent offers, replay safety, immutable terms and reconciliation. | RS-005 | **Specified** · [Billing contracts](EXECUTION-PLAN.md#hosted-identity-settings-and-billing) |
| <a id="topic-6-7"></a>6.7 | [Job, attempt and outbox data](docs/specs/commercial/part-c/06/6.7.md) | Verify durable acceptance, attempt provenance, reservations, cancellation, outbox delivery and replay. | RS-013 | **Specified** · [Operational data contracts](EXECUTION-PLAN.md#hosted-ai-accounting-consent-and-privacy) · [Background restore](docs/specs/v1.0/RS-019.md) |
| <a id="topic-6-8"></a>6.8 | [Constraints, privileges and transactions](docs/specs/commercial/part-c/06/6.8.md) | Exercise composite ownership, role isolation, locks, optimistic revisions and atomic publication and settlement. | CW-10 | **Specified** · [Database constraints](EXECUTION-PLAN.md#2-database-schema) · [Security architecture](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-6-9"></a>6.9 | [Migrations, backfills, indexing and capacity](docs/specs/commercial/part-c/06/6.9.md) | Plan compatible migrations, backfills, fixtures and rollback. Measure pooling and query performance for library, job, ledger and authorization paths. | CW-10 | **Partial** · [Prototype migration](EXECUTION-PLAN.md#1-proposed-repository-structure) · [Database contracts](EXECUTION-PLAN.md#2-database-schema) |
| <a id="topic-6-10"></a>6.10 | [File and object lifecycle](docs/specs/commercial/part-c/06/6.10.md) | Inventory file metadata, secure delivery, staging, quotas, retention, cleanup and orphan recovery. Verify rollback and restoration preserve ownership and deletion. | CW-10 | **Partial** · [Private artifact delivery](docs/specs/v1.0/RS-017.md) · [Restore and deletion](docs/specs/v1.0/RS-018.md) |
| <a id="topic-6-11"></a>6.11 | [Event storage and reporting data](docs/specs/commercial/part-c/06/6.11.md) | Decide where analytics and funnel events live, how they are kept apart from personal data, how long they are kept and who can query them. | RS-021 | **To specify** · Related [Measurement spec](docs/specs/v1.0/RS-021.md) · [Privacy spec](docs/specs/v1.0/RS-004.md) |
| <a id="topic-6-12"></a>6.12 | [Public links and collaboration data](docs/specs/commercial/part-c/06/6.12.md) | Keep records specific to future publishing and institutional workflows out of the V1.0 schema. | Deferred | **Deferred** · [Permissioned sharing](FUTURE.md#rs-041) · [Institutional tenancy](V2.0.md#rs-035) |

### 7. API contracts, events and integrations

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-7-1"></a>7.1 | [Internal API and typed client](docs/specs/commercial/part-c/07/7.1.md) | Implement and verify the typed internal routes, schema validation and compatible client and OpenAPI output where applicable. | RS-001 | **Specified** · [API operations](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Selected stack](REZI-ARCHITECTURE.md#production-stack) |
| <a id="topic-7-2"></a>7.2 | [HTTP conventions and access policy](docs/specs/commercial/part-c/07/7.2.md) | Define common errors, request IDs, idempotency, rate and size limits, pagination where needed, private caching and conflict responses. | RS-001 | **Partial** · [API operations](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Security requirements](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-7-3"></a>7.3 | [Entitlement, checkout and privacy operations](docs/specs/commercial/part-c/07/7.3.md) | Verify entitlement, checkout and privacy request paths under normal and failure cases. | RS-005 | **Specified** · [API contracts](EXECUTION-PLAN.md#v10-api-contracts-by-operation) |
| <a id="topic-7-4"></a>7.4 | [Role, owner-transfer, release-approval and seller-cutover operations](docs/specs/commercial/part-c/07/7.4.md) | Restricted bootstrap, grants, owner transfer, scoped settings authorization and atomic PostgreSQL first activation are locally verified. Hosted first activation, full release approval and seller cutover retain their existing gates. | RS-022 | **Specified** · [Local governance evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-governance-evidence) · [Ticket breakdown](docs/v1.0/IMPLEMENTATION-TICKETS.md#rs-022-topic-74) |
| <a id="topic-7-5"></a>7.5 | [Library and revision operations](docs/specs/commercial/part-c/07/7.5.md) | Complete request and response schemas for library, revision, sync and conflict operations. | RS-008 | **Partial** · [Sync, restore and delivery contracts](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Library spec](docs/specs/v1.0/RS-008.md) |
| <a id="topic-7-6"></a>7.6 | [Import, asset admission and export operations](docs/specs/commercial/part-c/07/7.6.md) | Complete request and response schemas for import work, storage admission and validated artifact results. | RS-010 | **Partial** · [Sync, restore and delivery contracts](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Product flows](PRD.md#4-flows-and-screen-specifications) |
| <a id="topic-7-7"></a>7.7 | [AI tasks, status and recovery](docs/specs/commercial/part-c/07/7.7.md) | Define task-specific payloads and status semantics, cancellation and retry, reconnect and polling or other approved status delivery, with ordering and replay tests. | RS-015 | **Partial** · [AI gateway](docs/specs/v1.0/RS-013.md) · [Background jobs](docs/specs/v1.0/RS-019.md) |
| <a id="topic-7-8"></a>7.8 | [Provider events and adapter contracts](docs/specs/commercial/part-c/07/7.8.md) | Confirm provider event formats and delivery tests for applicable integrations, signed ingress, safe replay, unknown outcomes and outages. | RS-005 | **Partial** · [Payment events](EXECUTION-PLAN.md#v10-api-contracts-by-operation) · [Production integrations](REZI-ARCHITECTURE.md#production-stack) |

### 8. Accounts, access and customer settings

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-8-1"></a>8.1 | [Signup and candidate eligibility](docs/specs/commercial/part-c/08/8.1.md) | Verify stable account mapping, session verification, market and age eligibility, and guardian paths for any enabled audience where applicable. | RS-002 | **Specified** · [Candidate identity](docs/specs/v1.0/RS-002.md) |
| <a id="topic-8-2"></a>8.2 | [Session lifecycle and account recovery](docs/specs/commercial/part-c/08/8.2.md) | Document supported sign-in methods and Clerk recovery handoff, session-expiry, sign-out and device/account switching behavior. | RS-002 | **Partial** · [Identity](docs/specs/v1.0/RS-002.md) · [Security architecture](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-8-3"></a>8.3 | [Candidate settings and preferences](docs/specs/commercial/part-c/08/8.3.md) | Define ownership and states for applicable account, billing and privacy settings, local data controls and approved per-action notification preferences. | RS-002 | **Partial** · [Settings and support screen](PRD.md#4-flows-and-screen-specifications) · [RS-003](docs/specs/v1.0/RS-003.md) |
| <a id="topic-8-4"></a>8.4 | [Authorization and account isolation](docs/specs/commercial/part-c/08/8.4.md) | Verify account-scoped CRUD, assistant calls, storage and workers. | RS-002 | **Specified** · [Identity](docs/specs/v1.0/RS-002.md) · [Security architecture](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-8-5"></a>8.5 | [Staff roles and access management](docs/specs/commercial/part-c/08/8.5.md) | Verify role assignment and owner transfer. Add staff sign-in with multi-factor authentication, least-privilege grants, periodic access review and same-day offboarding. | CW-03 | **Partial** · [Privileges and release ownership](docs/specs/v1.0/RS-022.md#founder-permissions-and-accountable-release-owner) · [Security architecture](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-8-6"></a>8.6 | [Pass expiry, portability and account closure](docs/specs/commercial/part-c/08/8.6.md) | Rehearse recovery, backup/restore eligibility, reauthenticated closure and erasure downstream. | RS-018 | **Specified** · [Read-only recovery and deletion](docs/specs/v1.0/RS-018.md) · [Portable backup](docs/specs/v1.0/RS-019.md) |
| <a id="topic-8-7"></a>8.7 | [Portable backup and restore](docs/specs/commercial/part-c/08/8.7.md) | Verify export of a candidate's own data, restore eligibility, background restore jobs and restore outcome messages. | RS-019 | **Specified** · [Portable backup](docs/specs/v1.0/RS-019.md) |
| <a id="topic-8-8"></a>8.8 | [Consented support access](docs/specs/commercial/part-c/08/8.8.md) | Use trace codes and expressly reviewed candidate attachments for approved support. **Proposed direct staff access** to candidate data would require explicit consent, an audit entry for each view and a prohibition on silent impersonation. | RS-003 | **To specify** · Related [Privacy and support](docs/specs/v1.0/RS-004.md) · [Operator settings](docs/specs/v1.0/RS-003.md) · [Operator page map](PAGE-MAP.md#restricted-operator-workspace) |
| <a id="topic-8-9"></a>8.9 | [Erasure propagation after account closure](docs/specs/commercial/part-c/08/8.9.md) | Trace a deletion through primary data, private artifacts, backups, processors, analytics and support records. Confirm to the candidate when it is complete and what is kept by law. | RS-018 | **Partial** · [Read-only recovery and deletion](docs/specs/v1.0/RS-018.md) · [Data contracts](EXECUTION-PLAN.md#2-database-schema) |
| <a id="topic-8-10"></a>8.10 | [Restore edge cases and backup compatibility](docs/specs/commercial/part-c/08/8.10.md) | Define behavior for old backup formats, restore into a non-empty library, a backup from a different account, oversized backups and a restore that fails halfway. | RS-019 | **To specify** · Related [Portable backup](docs/specs/v1.0/RS-019.md) |

## Part D. Design and build the product

### 9. Frontend platform, UX and accessibility

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-9-1"></a>9.1 | [Screen, route and state-ownership inventory](docs/specs/commercial/part-d/09/9.1.md) | Verify public, identity and checkout, candidate, and restricted operator flows. Confirm proposed paths and operator tooling placement during delivery. Verify route guards and which layer owns each piece of state. | CW-09 | **Partial** · [SaaS page map](PAGE-MAP.md) · [Screen and state map](design.md#screen-and-state-map) · [PRD screens and routes](PRD.md#4-flows-and-screen-specifications) · [Architecture](REZI-ARCHITECTURE.md#product-and-package-boundaries) |
| <a id="topic-9-2"></a>9.2 | [Visual foundations and branding](docs/specs/commercial/part-d/09/9.2.md) | Use shared Astro and React styles and the approved palette. Verify licensed assets, rendered contrast and the typed presentation projection. Keep document layout settings in the rendering contract. | CW-09 | **Specified** · [Token contract](design.md#token-contract) · [Type, density and motion](design.md#type-density-and-motion) · [Startup and runtime settings](docs/specs/v1.0/RS-003.md#configuration-classes) |
| <a id="topic-9-3"></a>9.3 | [Shared controls and feedback](docs/specs/commercial/part-d/09/9.3.md) | Verify keyboard and touch controls, focus restoration, field error associations, progress announcements and persistent outcomes. | CW-09 | **Specified** · [Shared components and states](design.md#shared-components-and-states) |
| <a id="topic-9-4"></a>9.4 | [Responsive editor and interaction](docs/specs/commercial/part-d/09/9.4.md) | Verify the shared Preview and Assistant pane on desktop and full-width tabs on mobile. Switching preserves stable form geometry, scroll, available caret state, pending proposals and conversation. Exercise reduced motion and keyboard navigation. | RS-009 | **Specified** · [Editor layout and interaction](design.md#editor-layout-and-interaction) · [Editor spec](docs/specs/v1.0/RS-009.md) · [Write and restore workflow](workflows.md#3-edit-save-and-restore-a-version) |
| <a id="topic-9-5"></a>9.5 | [AI, evidence and findings interaction](docs/specs/commercial/part-d/09/9.5.md) | Verify diff and evidence review, independent approval, reliable focus and return paths, errors and manual fallback. | RS-015 | **Specified** · [Evidence](docs/specs/v1.0/RS-011.md) · [Paid findings](docs/specs/v1.0/RS-014.md) · [Assistant](docs/specs/v1.0/RS-015.md) |
| <a id="topic-9-6"></a>9.6 | [UI states and content design](docs/specs/commercial/part-d/09/9.6.md) | Verify final labels and recovery copy for denied access, expiry, offline work, stale and withheld scores, and destructive confirmations. | CW-09 | **Partial** · [Screen and state map](design.md#screen-and-state-map) · [Score and finding presentation](design.md#score-and-finding-presentation) · [Glossary](GLOSSARY.md) |
| <a id="topic-9-7"></a>9.7 | [Accessibility evidence and conformance statement](docs/specs/commercial/part-d/09/9.7.md) | Collect keyboard, screen-reader, contrast, reduced-motion, reflow and device evidence. Publish an accessibility statement that states the conformance level actually reached and a contact for barriers. | CW-09 | **Partial** · [Frontend verification gates](design.md#verification-gates) |
| <a id="topic-9-8"></a>9.8 | [Language coverage and localization](docs/specs/commercial/part-d/09/9.8.md) | Explain English scoring and writing coverage and the separately qualified document and export coverage. Decide the interface language for V1.0 and the date, number and currency formats per market. | CW-09 | **Partial** · [English ATS policy](docs/specs/v1.0/RS-007.md) · [Multilingual export](docs/specs/v1.0/RS-017.md) |
| <a id="topic-9-9"></a>9.9 | [Browser, device and viewport support matrix](docs/specs/commercial/part-d/09/9.9.md) | List supported browsers, versions, operating systems and screen sizes, the fallback for the rest, and the browser features the local checker needs. | CW-09 | **To specify** · Related [Quality targets](PRD.md#5-non-functional-requirements) |
| <a id="topic-9-10"></a>9.10 | [Performance budgets and design handoff](docs/specs/commercial/part-d/09/9.10.md) | Record staging baselines, per-route bundle budgets, and responsive and performance evidence. | CW-08 | **Partial** · [Frontend implementation plan](design.md#frontend-implementation-plan) · [Verification gates](design.md#verification-gates) |

### 10. Resume creation and lifecycle

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-10-1"></a>10.1 | [Free ATS checker](docs/specs/commercial/part-d/10/10.1.md) | Verify that **Check my PDF — Free** leads to browser-local results. Show available checker results before any optional paid continuation. | RS-007 | **Specified** · [Free ATS checker](docs/specs/v1.0/RS-007.md) · [Approved homepage decisions](design.md#approved-decisions) |
| <a id="topic-10-2"></a>10.2 | [ATS scoring model governance](docs/specs/commercial/part-d/10/10.2.md) | Version the scoring model, keep a regression corpus, record calibration against independent reviews and define how a score change is communicated to candidates who already saw a score. | RS-007 | **To specify** · Related [English language profiles](docs/specs/v1.0/RS-007.md) · [Paid assessment](docs/specs/v1.0/RS-014.md) |
| <a id="topic-10-3"></a>10.3 | [Sources, parsing and recovery](docs/specs/commercial/part-d/10/10.3.md) | Verify text PDFs, DOCX and pasted text. Exercise source review, missing checker sessions, unsupported inputs and manual fallback. | RS-010 | **Specified** · [Import](docs/specs/v1.0/RS-010.md) |
| <a id="topic-10-4"></a>10.4 | [GitHub-sourced evidence](docs/specs/commercial/part-d/10/10.4.md) | Verify selected public repositories, project attribution, rate-limit handling and what is stored from a repository. | RS-016 | **Specified** · [GitHub analysis](docs/specs/v1.0/RS-016.md) |
| <a id="topic-10-5"></a>10.5 | [Evidence and confirmed facts](docs/specs/commercial/part-d/10/10.5.md) | Trace claims to confirmed facts and exercise fact retraction. | RS-011 | **Specified** · [Confirmed facts](docs/specs/v1.0/RS-011.md) |
| <a id="topic-10-6"></a>10.6 | [Role tailoring](docs/specs/commercial/part-d/10/10.6.md) | Keep job match separate from ATS assessment. Treat pasted job text as untrusted input and cap its size. | RS-012 | **Specified** · [Pasted-job tailoring](docs/specs/v1.0/RS-012.md) |
| <a id="topic-10-7"></a>10.7 | [Draft Library, revisions and sync](docs/specs/commercial/part-d/10/10.7.md) | Verify save, reopen, version restore, concurrent edits, local cache isolation, conflicts and legacy migration. | RS-008 | **Specified** · [Library spec](docs/specs/v1.0/RS-008.md) · [Cloud authority](docs/adr/0001-cloud-authoritative-resume-and-fact-history.md) |
| <a id="topic-10-8"></a>10.8 | [Templates, editing and previews](docs/specs/commercial/part-d/10/10.8.md) | Verify original templates, configured fonts and paper sizes, preview behavior and preservation of approved content. | RS-009 | **Specified** · [Editor and templates](docs/specs/v1.0/RS-009.md) · [Export architecture](REZI-ARCHITECTURE.md#final-document-exports) |
| <a id="topic-10-9"></a>10.9 | [Template, font and asset originality](docs/specs/commercial/part-d/10/10.9.md) | Keep licence evidence for every font and asset and a check that each template is original work, tied to the rules in 3.5. | RS-009 | **To specify** · Related [Editor and templates](docs/specs/v1.0/RS-009.md) |
| <a id="topic-10-10"></a>10.10 | [AI writing and graceful degradation](docs/specs/commercial/part-d/10/10.10.md) | Verify authorization, English writing, bounded tasks, cancellation, failures and continued manual editing. | RS-015 | **Specified** · [AI authorization and usage](docs/specs/v1.0/RS-013.md) · [Shared editor actions](docs/specs/v1.0/RS-015.md) |
| <a id="topic-10-11"></a>10.11 | [Paid findings lifecycle](docs/specs/commercial/part-d/10/10.11.md) | Pass the independent scoring gates. Define when findings are fresh, stale or withheld and how a candidate refreshes them. | RS-014 | **Specified** · [Paid findings](docs/specs/v1.0/RS-014.md) · [Free checker](docs/specs/v1.0/RS-007.md) |
| <a id="topic-10-12"></a>10.12 | [Exact-file delivery](docs/specs/commercial/part-d/10/10.12.md) | Pass the multilingual format gates. Deliver the exact passing PDF or DOCX bytes subject to current authorization. | RS-017 | **Specified** · [Validated delivery](docs/specs/v1.0/RS-017.md) |
| <a id="topic-10-13"></a>10.13 | [Tailoring evaluation and fact-faithfulness checks](docs/specs/commercial/part-d/10/10.13.md) | Build an evaluation set of resume and job pairs. Check that every suggested change traces to a confirmed fact and measure how often a suggestion invents a claim. | RS-012 | **To specify** · Related [Pasted-job tailoring](docs/specs/v1.0/RS-012.md) · [Confirmed facts](docs/specs/v1.0/RS-011.md) |
| <a id="topic-10-14"></a>10.14 | [Finding catalog and fix guidance](docs/specs/commercial/part-d/10/10.14.md) | Keep a versioned catalog of findings with wording, severity and fix guidance, and check each entry against independent ATS review evidence. | RS-014 | **To specify** · Related [Paid findings](docs/specs/v1.0/RS-014.md) |
| <a id="topic-10-15"></a>10.15 | [Repository analysis limits and fallbacks](docs/specs/commercial/part-d/10/10.15.md) | Set repository size and activity limits, refuse private repositories, handle forks and archived projects, and fall back to manual entry when the provider is down. | RS-016 | **To specify** · Related [GitHub analysis](docs/specs/v1.0/RS-016.md) |
| <a id="topic-10-16"></a>10.16 | [Sharing, OCR and broader workflow](docs/specs/commercial/part-d/10/10.16.md) | Preserve their separate release placements and qualifications. | Deferred | **Deferred** · [Permissioned sharing](FUTURE.md#rs-041) · [OCR](FUTURE.md#rs-062) · [Application workspace](V1.2.md) |

### 11. AI, rendering and export engineering

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-11-1"></a>11.1 | [Workflow transitions and typed results](docs/specs/commercial/part-d/11/11.1.md) | Verify scoped context, fact attestation, generated proposals, current-state validation and explicit application. | RS-015 | **Specified** · [AI review workflow](workflows.md#5-review-ai-proposals) · [AI architecture](PRD.md#8-ai-architecture-and-validation) |
| <a id="topic-11-2"></a>11.2 | [Prompts, models, tools and budgets](docs/specs/commercial/part-d/11/11.2.md) | Qualify the exact English writing prompt, model and permitted tool combinations. Exercise route changes, cancellation, budgets, failover and spending reconciliation. | RS-013 | **Specified** · [AI configuration](docs/specs/v1.0/RS-003.md#v10-policy-interfaces) · [AI gateway](docs/specs/v1.0/RS-013.md) |
| <a id="topic-11-3"></a>11.3 | [Model change control and output quality monitoring](docs/specs/commercial/part-d/11/11.3.md) | Version prompts and models, re-run the evaluation set before any change ships, watch live output quality and cost per task, and keep a rollback path. | RS-013 | **To specify** · Related [AI gateway](docs/specs/v1.0/RS-013.md) · [Cost controls](REZI-ARCHITECTURE.md#inference-cost-controls) |
| <a id="topic-11-4"></a>11.4 | [Intake, extraction and fact provenance](docs/specs/commercial/part-d/11/11.4.md) | Verify safe bounded extraction, original source references, ambiguous inputs and project attribution. | RS-011 | **Specified** · [Import](docs/specs/v1.0/RS-010.md) · [Facts](docs/specs/v1.0/RS-011.md) · [GitHub](docs/specs/v1.0/RS-016.md) |
| <a id="topic-11-5"></a>11.5 | [Render, document fidelity and isolation](docs/specs/commercial/part-d/11/11.5.md) | Qualify renderer, template and font combinations, preserve original scripts, and verify exact inspected bytes and private delivery. | RS-017 | **Specified** · [Final document exports](REZI-ARCHITECTURE.md#final-document-exports) · [Export spec](docs/specs/v1.0/RS-017.md) |
| <a id="topic-11-6"></a>11.6 | [Multilingual document and export matrix](docs/specs/commercial/part-d/11/11.6.md) | Qualify each language, script and paper-size combination separately from English scoring and writing, and state which ones are supported. | RS-017 | **Specified** · [Multilingual export](docs/specs/v1.0/RS-017.md) |
| <a id="topic-11-7"></a>11.7 | [Evaluation and release evidence](docs/specs/commercial/part-d/11/11.7.md) | Record passing independent ATS reviews, AI claim and resilience evidence, and the multilingual PDF and DOCX acceptance matrix. | CW-08 | **Specified** · [English language profiles](docs/specs/v1.0/RS-007.md) · [Paid assessment](docs/specs/v1.0/RS-014.md) · [Acceptance suite](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist) |

## Part E. Take payment and control risk

### 12. Checkout, entitlements and finance

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-12-1"></a>12.1 | [Offers and pass lifecycle](docs/specs/commercial/part-e/12/12.1.md) | Verify one active pass, repeat purchase after expiry and version-pinned terms. | RS-005 | **Specified** · [Checkout and the 30-day pass](docs/specs/v1.0/RS-005.md) |
| <a id="topic-12-2"></a>12.2 | [Usage accounting and allowances](docs/specs/commercial/part-e/12/12.2.md) | Verify quota reserve, settle and expiry, and usable manual paths when AI is exhausted. | RS-013 | **Specified** · [Usage accounting](docs/specs/v1.0/RS-013.md) · [Checkout and the 30-day pass](docs/specs/v1.0/RS-005.md) |
| <a id="topic-12-3"></a>12.3 | [Checkout, payment methods and failure handling](docs/specs/commercial/part-e/12/12.3.md) | Verify the checkout status and safe retry paths. Confirm the payment methods offered per market, strong customer authentication, failed and pending payments, and delayed confirmation. | RS-005 | **Partial** · [Payments spec](docs/specs/v1.0/RS-005.md) · [Identity and purchase map](PAGE-MAP.md#identity-and-purchase) |
| <a id="topic-12-4"></a>12.4 | [Receipts, invoices and billing history](docs/specs/commercial/part-e/12/12.4.md) | Confirm receipt responsibility, delivery, tax invoice content per market, verified access to billing history and correction routing. | RS-005 | **Partial** · [Payments spec](docs/specs/v1.0/RS-005.md) · [Billing settings map](PAGE-MAP.md#candidate-workspace) |
| <a id="topic-12-5"></a>12.5 | [Refund terms and grant mechanics](docs/specs/commercial/part-e/12/12.5.md) | Publish the refund terms and define how a refund or adjustment reverses or changes a grant. The approval runbook is in 2.5. | RS-005 | **Partial** · [Pass and refund controls](docs/specs/v1.0/RS-005.md) |
| <a id="topic-12-6"></a>12.6 | [Provider reliability and seller cutover](docs/specs/commercial/part-e/12/12.6.md) | Qualify Dodo and the chosen merchant, then verify signed events, replay and duplicate prevention, payout reconciliation, seller cutover and refunds through the originating merchant. | RS-005 | **Specified** · [Payment architecture](REZI-ARCHITECTURE.md#payment-provider-boundary) · [Seller change and validation](docs/specs/v1.0/RS-005.md#decision-and-validation) |
| <a id="topic-12-7"></a>12.7 | [Subscriptions, proration, top-ups and buying for others](docs/specs/commercial/part-e/12/12.7.md) | Keep the commercial model within the approved individual pass and its allowances. | Deferred | **Deferred** · [Commercial experiments](FUTURE.md#rs-040) · [Institutional sponsorship](V2.0.md#rs-035) |

### 13. Fraud, abuse and risk

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-13-1"></a>13.1 | [Payment fraud, card testing and dispute risk](docs/specs/commercial/part-e/13/13.1.md) | Specify checkout fraud controls and the review path for flagged orders. Evaluate a dispute-rate trigger under the shared RS-003 configuration and RS-022 pause policy. | RS-005 | **To specify** · Related [Payment architecture](REZI-ARCHITECTURE.md#payment-provider-boundary) · [Safety pauses](REZI-ARCHITECTURE.md#production-safety-pauses) |
| <a id="topic-13-2"></a>13.2 | [Account abuse and pass sharing](docs/specs/commercial/part-e/13/13.2.md) | Define limits for multiple accounts, shared credentials and repeat refund requests against the one-active-pass rule. | RS-002 | **To specify** · Related [Candidate identity](docs/specs/v1.0/RS-002.md) · [Pass rules](docs/specs/v1.0/RS-005.md) |
| <a id="topic-13-3"></a>13.3 | [AI and compute cost abuse](docs/specs/commercial/part-e/13/13.3.md) | Verify per-account and per-source limits, budget triggers and the automatic pause when spend crosses its cap. | RS-013 | **Partial** · [Cost controls](REZI-ARCHITECTURE.md#inference-cost-controls) · [Security requirements](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |
| <a id="topic-13-4"></a>13.4 | [Upload, file and malware abuse](docs/specs/commercial/part-e/13/13.4.md) | Enforce approved file type, size and page limits in the browser import flow. **Proposed additions** include import rate limits and scanning or quarantine for uploads already authorized for hosted processing. Original checker PDFs remain session-local. | RS-010 | **To specify** · Related [Import](docs/specs/v1.0/RS-010.md) · [Security requirements](REZI-ARCHITECTURE.md#security-and-privacy-requirements) |

## Part F. Take the product to market

### 14. Public website, discovery, onboarding and lifecycle

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-14-1"></a>14.1 | [Brand, site structure and core pages](docs/specs/commercial/part-f/14/14.1.md) | Implement the approved navigation, original template previews and checker-first homepage. Finalize public copy, assets and policy pages. | RS-006 | **Partial** · [Public experience](docs/specs/v1.0/RS-006.md) · [Public page map](PAGE-MAP.md#public-website) · [Approved public design](design.md#public-experience-and-candidate-journeys) |
| <a id="topic-14-2"></a>14.2 | [Guided demo](docs/specs/commercial/part-f/14/14.2.md) | Verify that **See the demo** opens a synthetic walkthrough that uses no real candidate data. | RS-006 | **Specified** · [Synthetic demo](docs/specs/v1.0/RS-006.md) · [Approved homepage decisions](design.md#approved-decisions) |
| <a id="topic-14-3"></a>14.3 | [Pricing and pre-purchase disclosures](docs/specs/commercial/part-f/14/14.3.md) | Confirm public pricing, currency, allowances, expiry, refunds and recovery display from the same approved offer that checkout uses. | RS-006 | **Specified** · [Public pricing](docs/specs/v1.0/RS-006.md) · [Pass rules](docs/specs/v1.0/RS-005.md) |
| <a id="topic-14-4"></a>14.4 | [Checker results to checkout handoff](docs/specs/commercial/part-f/14/14.4.md) | Verify that the session-local PDF carries into checkout and back, and that checker results stay visible before payment. | RS-007 | **Specified** · [Checkout and checker handoff](design.md#checker-results-checkout-and-funnel-measurement) · [Free ATS checker](docs/specs/v1.0/RS-007.md) |
| <a id="topic-14-5"></a>14.5 | [Signup to first useful export](docs/specs/commercial/part-f/14/14.5.md) | Verify the first empty library, eligible and unavailable markets, delayed payment, session-local PDF reuse or reselection, reviewed import and first validated export. | RS-006 | **Specified** · [First-export journey](PAGE-MAP.md) · [Checkout and checker handoff](design.md#checker-results-checkout-and-funnel-measurement) · [Import handoff](docs/specs/v1.0/RS-010.md) |
| <a id="topic-14-6"></a>14.6 | [Discovery, SEO and social previews](docs/specs/commercial/part-f/14/14.6.md) | Define public metadata, canonical links, sitemap, indexing and social preview basics for the launch pages. Keep private routes out of indexing. | CW-06 | **Partial** · [Go-to-market plan](PRD.md#10-go-to-market) |
| <a id="topic-14-7"></a>14.7 | [Launch materials and distribution](docs/specs/commercial/part-f/14/14.7.md) | Prepare the announcement and demo assets, campaign tagging, channel owners and launch publishing checklist. | CW-06 | **Partial** · [Go-to-market plan](PRD.md#10-go-to-market) · [Attribution](docs/specs/v1.0/RS-021.md) |
| <a id="topic-14-8"></a>14.8 | [Pilot recruitment and waitlist](docs/specs/commercial/part-f/14/14.8.md) | Choose the pilot cohort sources, invitation and waitlist flow, consent for feedback and the caps for each admission stage. | CW-06 | **To specify** · Related [Go-to-market plan](PRD.md#10-go-to-market) · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |
| <a id="topic-14-9"></a>14.9 | [Lifecycle messaging and repurchase](docs/specs/commercial/part-f/14/14.9.md) | Deliver the approved recovery reminder. **Proposed messages** include expiry reminders, repurchase prompts and win-back messages for the non-renewing pass. Any approved additions must honor applicable consent and preferences. | CW-11 | **To specify** · Related [Recovery reminders](docs/specs/v1.0/RS-018.md) · [Privacy spec](docs/specs/v1.0/RS-004.md) |
| <a id="topic-14-10"></a>14.10 | [Examples library, partnerships, affiliates and referrals](docs/specs/commercial/part-f/14/14.10.md) | Keep these out of V1.0 until a release decision assigns them. | Deferred | **Deferred** · [Examples and acquisition expansion](V1.1.md#rs-027) · [Commercial experiments](FUTURE.md#rs-040) |

## Part G. Earn trust

### 15. Privacy and data governance

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-15-1"></a>15.1 | [Privacy controls and vendor data use](docs/specs/commercial/part-g/15/15.1.md) | Approved bounded slice (versioned privacy policy, append-only consent ledger, protected API/UI and optional-analytics admission guard) is locally verified. Hosted qualification, legal copy, public notices, support/rights/recovery, analytics exporters and AI disclosure integration remain open. | RS-004 | **Specified** · [Privacy spec](docs/specs/v1.0/RS-004.md) · [Local privacy evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-privacy-controls-evidence) · [Hosted AI consent](docs/specs/v1.0/RS-013.md) |
| <a id="topic-15-2"></a>15.2 | [Data inventory, retention and recovery](docs/specs/commercial/part-g/15/15.2.md) | Build the data inventory by store and provider for resumes, files, audit, payments, support, telemetry and backups. Map access, retention, deletion and exceptions. | RS-004 | **Partial** · [Data contracts](EXECUTION-PLAN.md#2-database-schema) · [Deletion and recovery](docs/specs/v1.0/RS-018.md) |
| <a id="topic-15-3"></a>15.3 | [Rights request workflow](docs/specs/commercial/part-g/15/15.3.md) | Define intake, identity check, deadlines and response templates for access, correction, deletion, portability and objection requests. Name who answers and where the request is logged. | RS-004 | **To specify** · Related [Read-only recovery and deletion](docs/specs/v1.0/RS-018.md) · [Portable backup](docs/specs/v1.0/RS-019.md) |
| <a id="topic-15-4"></a>15.4 | [Consent records, cookies and analytics governance](docs/specs/commercial/part-g/15/15.4.md) | Record each consent choice with its policy version, show a cookie and tag notice where a market requires it and list every tag allowed on public and signed-in pages. | RS-004 | **To specify** · Related [Privacy spec](docs/specs/v1.0/RS-004.md) · [Attribution](docs/specs/v1.0/RS-021.md) |
| <a id="topic-15-5"></a>15.5 | [Personal-data breach response and notification](docs/specs/commercial/part-g/15/15.5.md) | Set the triage test for a personal-data breach, the regulator and candidate notice deadlines per market, the approver and the message templates. | CW-05 | **To specify** · Related [Incident coverage](REZI-ARCHITECTURE.md#launch-incident-coverage) |

### 16. Security engineering and operations

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-16-1"></a>16.1 | [Application security and abuse controls](docs/specs/commercial/part-g/16/16.1.md) | Maintain a threat review and acceptance evidence for access boundaries, account isolation, service and AI abuse limits, and billing replay. | CW-03 | **Partial** · [Security requirements](REZI-ARCHITECTURE.md#security-and-privacy-requirements) · [Safety pauses](REZI-ARCHITECTURE.md#production-safety-pauses) |
| <a id="topic-16-2"></a>16.2 | [Untrusted content and prompt-injection defense](docs/specs/commercial/part-g/16/16.2.md) | Test uploaded documents, repository content and pasted job text for instructions aimed at the AI, hidden text and parser exploits. Record the result per input type. | CW-03 | **Partial** · [Security requirements](REZI-ARCHITECTURE.md#security-and-privacy-requirements) · [AI architecture](PRD.md#8-ai-architecture-and-validation) |
| <a id="topic-16-3"></a>16.3 | [Security operations and disclosure](docs/specs/commercial/part-g/16/16.3.md) | Record vulnerability reporting intake, dependency and credential maintenance, access reviews, incident triage and approved customer communication. | CW-03 | **To specify** · Related [incident coverage](REZI-ARCHITECTURE.md#launch-incident-coverage) |
| <a id="topic-16-4"></a>16.4 | [Penetration testing and security review cadence](docs/specs/commercial/part-g/16/16.4.md) | The **proposed launch gate** calls for an independent test before paid admission and closure of its findings. The proposal also covers the review cadence after launch. The approved release checklist governs launch. | CW-03 | **To specify** · Related [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |
| <a id="topic-16-5"></a>16.5 | [Trust page, security questionnaires and certification decision](docs/specs/commercial/part-g/16/16.5.md) | Publish a short security and privacy page, prepare answers to common vendor questionnaires and record whether SOC 2 or ISO 27001 is in or out of scope for the pilot. | CW-03 | **To specify** · Related [Privacy and compliance](PRD.md#11-privacy-security-and-compliance-requirements) |

## Part H. Run the service

### 17. Support and customer success

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-17-1"></a>17.1 | [Help content and knowledge base](docs/specs/commercial/part-h/17/17.1.md) | Write the help articles for payment, checker, export, account recovery and deletion, and keep them in step with the product. | CW-04 | **Partial** · [Privacy and support spec](docs/specs/v1.0/RS-004.md) · [Public experience](docs/specs/v1.0/RS-006.md) |
| <a id="topic-17-2"></a>17.2 | [Support channels, triage and staffing](docs/specs/commercial/part-h/17/17.2.md) | Define the staffed contact, hours, languages, triage categories, response targets, escalation and who covers absences. | CW-04 | **Partial** · [Privacy and support spec](docs/specs/v1.0/RS-004.md) · [Public experience](docs/specs/v1.0/RS-006.md) |
| <a id="topic-17-3"></a>17.3 | [Support playbooks and reply macros](docs/specs/commercial/part-h/17/17.3.md) | Write step-by-step playbooks and approved replies for failed payment, refund request, checker mismatch, failed export, locked account and deletion. | CW-04 | **To specify** · Related [Privacy and support spec](docs/specs/v1.0/RS-004.md) |
| <a id="topic-17-4"></a>17.4 | [Support quality and contact analytics](docs/specs/commercial/part-h/17/17.4.md) | Track first response, resolution time, contact reasons and satisfaction, and feed repeated reasons to product and help content. | CW-04 | **To specify** · Related [Pilot tracking](docs/specs/v1.0/RS-021.md) |
| <a id="topic-17-5"></a>17.5 | [Feedback and retention workflow](docs/specs/commercial/part-h/17/17.5.md) | Record how candidate feedback and support trends feed V1.0 priorities, with applicable consent and privacy handling. | RS-021 | **Partial** · [Pilot tracking](docs/specs/v1.0/RS-021.md) · [Go-to-market plan](PRD.md#10-go-to-market) |

### 18. Operator and administration tools

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-18-1"></a>18.1 | [Operator tools and audit](docs/specs/commercial/part-h/18/18.1.md) | Verify scoped settings publication, pause controls and role transfer. Confirm tool placement, audit log retention and review, and runbooks for redacted diagnosis, billing reconciliation and rights requests. | RS-003 | **Partial** · [Operator page map](PAGE-MAP.md#restricted-operator-workspace) · [Operator settings](docs/specs/v1.0/RS-003.md) · [Role governance](docs/specs/v1.0/RS-022.md#founder-permissions-and-accountable-release-owner) |
| <a id="topic-18-2"></a>18.2 | [Support console](docs/specs/commercial/part-h/18/18.2.md) | A **proposed support console** would provide redacted candidate lookup, order and entitlement views, and scoped adjustments. Any approved action needs a reason and an audit entry. Review alongside 8.8 and 18.1. | CW-04 | **To specify** · Related [Operator page map](PAGE-MAP.md#restricted-operator-workspace) |

### 19. Customer communications

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-19-1"></a>19.1 | [Transactional email and notification catalog](docs/specs/commercial/part-h/19/19.1.md) | List each approved message, trigger, provider, recipient, opt-in rules, safe template and retry/delivery handling. Verify who handles delivery failures. | CW-11 | **Partial** · [Checkout and receipts](docs/specs/v1.0/RS-005.md) · [Recovery reminders](docs/specs/v1.0/RS-018.md) · [Restore outcomes](docs/specs/v1.0/RS-019.md) |
| <a id="topic-19-2"></a>19.2 | [Sender setup and deliverability](docs/specs/commercial/part-h/19/19.2.md) | Set up the sending domain with SPF, DKIM and DMARC, handle bounces and complaints, keep a suppression list and watch inbox placement. | CW-11 | **To specify** · Related [Production stack](REZI-ARCHITECTURE.md#production-stack) |
| <a id="topic-19-3"></a>19.3 | [Service communications and status](docs/specs/commercial/part-h/19/19.3.md) | Choose the minimal status and maintenance communication path for the pilot, owners and contact templates. A dedicated status product is a separate scope choice. | CW-11 | **To specify** · Related [incident coverage](REZI-ARCHITECTURE.md#launch-incident-coverage) |
| <a id="topic-19-4"></a>19.4 | [Release notes and policy-change notices](docs/specs/commercial/part-h/19/19.4.md) | Decide what changes get a customer notice, the channel, the lead time and the owner who approves the text. | CW-11 | **To specify** · Related [Policy versioning](#topic-3-2) |

## Part I. Operate in production

### 20. Infrastructure and production operations

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-20-1"></a>20.1 | [DNS, TLS, routing and edge cache](docs/specs/commercial/part-i/20/20.1.md) | Record domain and DNS ownership, certificate and redirects, origin trust, same-origin API routing, restricted origins and public/private cache checks. | CW-05 | **Partial** · [Deployable routing](EXECUTION-PLAN.md#1-proposed-repository-structure) · [Server and client policy](docs/specs/v1.0/RS-003.md#consumption) |
| <a id="topic-20-2"></a>20.2 | [Capacity, performance and spend](docs/specs/commercial/part-i/20/20.2.md) | Record measured resource and service limits, scaling and budget triggers, spend alerts per provider and capacity evidence for approved rollout stages. | CW-05 | **Partial** · [Quality targets](PRD.md#5-non-functional-requirements) · [Cost controls](REZI-ARCHITECTURE.md#inference-cost-controls) · [Rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |
| <a id="topic-20-3"></a>20.3 | [Observability, service targets and alerting](docs/specs/commercial/part-i/20/20.3.md) | Map health signals, dashboards and alert routes to owners for identity, payments, AI, database, storage and jobs. Set service targets, and keep logs redacted of personal data. | CW-05 | **Partial** · [Production stack](REZI-ARCHITECTURE.md#production-stack) · [Incident coverage](REZI-ARCHITECTURE.md#launch-incident-coverage) |
| <a id="topic-20-4"></a>20.4 | [On-call, escalation and incident response](docs/specs/commercial/part-i/20/20.4.md) | Define severity levels, the on-call rota, escalation paths, the fallback for each provider and the blameless review after an incident. Rehearse before paid admission. | CW-05 | **Partial** · [Incident coverage](REZI-ARCHITECTURE.md#launch-incident-coverage) · [Safety pauses](REZI-ARCHITECTURE.md#production-safety-pauses) |
| <a id="topic-20-5"></a>20.5 | [Runbook library and operational readiness review](docs/specs/commercial/part-i/20/20.5.md) | Keep one index of runbooks, each with an owner and a last-rehearsed date. Review each against the production readiness check in 23.3. | CW-05 | **To specify** · Related [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |

### 21. Backup, disaster recovery and continuity

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-21-1"></a>21.1 | [Backup, restoration and continuity](docs/specs/commercial/part-i/21/21.1.md) | Run real isolated restoration and verify record-specific targets, deletion replay and original-merchant reconciliation before reopening. | RS-020 | **Specified** · [Hosted disaster recovery](docs/specs/v1.0/RS-020.md) · [Recovery targets](PRD.md#disaster-recovery-targets) |
| <a id="topic-21-2"></a>21.2 | [Recovery rehearsal cadence and evidence](docs/specs/commercial/part-i/21/21.2.md) | Set how often restores are rehearsed, who signs the evidence and what failure blocks a release. | RS-020 | **Partial** · [Hosted disaster recovery](docs/specs/v1.0/RS-020.md) |
| <a id="topic-21-3"></a>21.3 | [Business continuity, vendor exit and key-person cover](docs/specs/commercial/part-i/21/21.3.md) | Record what happens if a core provider fails for good, if the owner is unavailable, or if credentials are lost. Name the backup holder for each critical account. | RS-020 | **To specify** · Related [Hosted disaster recovery](docs/specs/v1.0/RS-020.md) |
| <a id="topic-21-4"></a>21.4 | [Service wind-down and pass-holder protection](docs/specs/commercial/part-i/21/21.4.md) | The **proposed wind-down policy** would set a shutdown notice period, refunds for unused pass time and a final data export window. Use existing recovery, backup and deletion rights when planning a wind-down. | RS-020 | **To specify** · Related [Read-only recovery and deletion](docs/specs/v1.0/RS-018.md) · [Portable backup](docs/specs/v1.0/RS-019.md) |

## Part J. Prove it and launch

### 22. Quality, evaluation and acceptance

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-22-1"></a>22.1 | [Test strategy, harness and reusable fixtures](docs/specs/commercial/part-j/22/22.1.md) | Organize component, browser, integration, real-database, provider sandbox and export fixtures with repeatable data and CI artifacts. Use synthetic data, never production resumes, in every test environment. | CW-08 | **Partial** · [Acceptance suite](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist) · [Configuration fixture requirements](docs/specs/v1.0/RS-003.md#acceptance-and-launch-gate) |
| <a id="topic-22-2"></a>22.2 | [Acceptance and regression suites](docs/specs/commercial/part-j/22/22.2.md) | Link passing feature, contract, security, accessibility, payment, provider, document and recovery evidence to the exact release candidate and policy versions. | CW-08 | **Specified** · [Cross-cutting tests](EXECUTION-PLAN.md#cross-cutting-acceptance-checklist) · [Configuration coverage](docs/v1.0/CONFIGURATION-COVERAGE.md) |
| <a id="topic-22-3"></a>22.3 | [Performance, load and capacity testing](docs/specs/commercial/part-j/22/22.3.md) | Run load tests on checker, import, AI and export paths at the cap of each rollout stage and record the limits found. | CW-08 | **To specify** · Related [Quality targets](PRD.md#5-non-functional-requirements) |
| <a id="topic-22-4"></a>22.4 | [User acceptance, beta cohort and defect policy](docs/specs/commercial/part-j/22/22.4.md) | Run the customer journey with real testers, triage defects by severity and state which severities block release. | CW-08 | **To specify** · Related [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |

### 23. Launch readiness

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-23-1"></a>23.1 | [Launch rehearsal and go/no-go](docs/specs/commercial/part-j/23/23.1.md) | Rehearse the customer journey and operational failure paths. Obtain human sign-off on the exact deployment, approved markets and offer, staffing and rollout stage. | RS-022 | **Specified** · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) · [V1.0 release gates](v1feature.md#release-gates) |
| <a id="topic-23-2"></a>23.2 | [Controlled paid rollout and stage gates](docs/specs/commercial/part-j/23/23.2.md) | Define the admission caps, the evidence needed to move to the next stage and the conditions that pause or reverse a stage. | RS-022 | **Partial** · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) · [Safety pauses](REZI-ARCHITECTURE.md#production-safety-pauses) |
| <a id="topic-23-3"></a>23.3 | [Production readiness review](docs/specs/commercial/part-j/23/23.3.md) | Verify that the roles and on-call contacts required by the approved release checklist are assigned, reachable and have the necessary access. Confirm other work-package contacts as each package is prepared. | RS-022 | **To specify** · Related [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) · [Role governance](docs/specs/v1.0/RS-022.md#founder-permissions-and-accountable-release-owner) |

## Part K. Measure, learn and control scope

### 24. Analytics and business reporting

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-24-1"></a>24.1 | [Product analytics and business reporting](docs/specs/commercial/part-k/24/24.1.md) | Record reporting owners and reconcile activation, repeat use and repurchase. | RS-021 | **Partial** · [Measurement spec](docs/specs/v1.0/RS-021.md) · [Outcome definitions](PRD.md#2-outcomes-and-measurement) |
| <a id="topic-24-2"></a>24.2 | [Event taxonomy and attribution](docs/specs/commercial/part-k/24/24.2.md) | Verify consented checker-to-checkout attribution and authoritative checkout-to-validated-export measurement. Name each event, its properties and its owner. | RS-021 | **Partial** · [Measurement spec](docs/specs/v1.0/RS-021.md) · [Checker and checkout funnels](design.md#checker-results-checkout-and-funnel-measurement) |
| <a id="topic-24-3"></a>24.3 | [Revenue, margin and cohort reporting](docs/specs/commercial/part-k/24/24.3.md) | Reconcile support, cost and net contribution against the ledger and report them by cohort. | CW-01 | **Partial** · [Outcome definitions](PRD.md#2-outcomes-and-measurement) · [Settlement records](EXECUTION-PLAN.md#hosted-identity-settings-and-billing) |
| <a id="topic-24-4"></a>24.4 | [Pilot measurement](docs/specs/commercial/part-k/24/24.4.md) | Record the pilot cohorts, the metrics each stage must reach and who reviews them. | RS-021 | **Partial** · [Pilot measurement](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Pilot tracking](docs/specs/v1.0/RS-021.md) |

### 25. Post-launch learning and scope control

| ID | Spec topic | Scope and follow-up | Owner | Coverage and sources |
| --- | --- | --- | --- | --- |
| <a id="topic-25-1"></a>25.1 | [Post-launch learning and controlled growth](docs/specs/commercial/part-k/25/25.1.md) | Set the cadence for reviewing feedback, support volume, margins, reliability and cohorts. Record evidence for rollout expansion and product decisions. | CW-06 | **Partial** · [Pilot measurement](EXECUTION-PLAN.md#3-v10-implementation-phases) · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |
| <a id="topic-25-2"></a>25.2 | [Deferred capabilities and scope changes](docs/specs/commercial/part-k/25/25.2.md) | Use the assigned release and review checkpoint for new product capabilities and qualification. Native apps, further interface languages and business buyers also need a release decision before work starts. | Deferred | **Deferred** · [Release roadmap](SPEC-INDEX.md#releases) |

## Commercial gaps to carry into delivery

The PDF's pre-code checkpoint records a planning milestone. The [PRD checkpoint](PRD.md#open-questions) already permits local implementation. The [approved release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) governs readiness for checkout and production release, each of which requires separate approval. An independent penetration test remains a [proposed gate](#topic-16-4).

| When | Close-out work | Owners | Existing checkpoint |
| --- | --- | --- | --- |
| Upfront commercial planning | Track entity, seller, markets, pricing and policy drafts (sections 1–3). Name the owners and approvers for the work packages. Qualify the applicable items at the approved release checkpoints. | CW-01, CW-02, RS-005, RS-022 | [Approval checkpoint](PRD.md#open-questions) · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |
| Foundation | Establish the dedicated private remote and isolated provider environments. Record the hosted smoke path, provider and environment matrix, and domain and credential ownership. Continue from verified identity to runtime publication. | RS-001, RS-003, CW-07, CW-12 | [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress) · [RS-001–RS-003 tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md#tickets) |
| As product surfaces are built | Implement the approved journeys and collect screen, state and accessibility evidence. Complete the public copy and policy set, transaction message catalog, data inventory and support guidance. | RS-004 to RS-019, CW-04, CW-09, CW-11 | [Frontend plan](design.md#frontend-implementation-plan) · [RS-004, RS-006 and V1.0 product tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md#tickets) |
| Before paid admissions | Confirm seller, markets and finance operations, review public terms, verify production contacts and staff access, exercise deployment, incident and recovery runbooks, and attach the evidence required by the approved release checklist. | RS-005, RS-020, RS-022, CW-01, CW-03, CW-05, CW-08 | [RS-005](docs/specs/v1.0/RS-005.md) · [RS-022](docs/specs/v1.0/RS-022.md) · [Release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) |
| During the controlled pilot | Reconcile financial and product metrics, review feedback and staffing, and record capacity and rollout decisions. | RS-021, CW-01, CW-06 | [RS-021](docs/specs/v1.0/RS-021.md) · [Controlled rollout](REZI-ARCHITECTURE.md#controlled-paid-rollout) |

## Operating work packages

The 22 approved specs define product behavior. These 12 work packages track commercial and operating deliverables for finance, legal review, support staffing, security testing, release engineering and production operations. Name and approve the accountable package owners and track their deliverables in the [implementation tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md). Use the [approved release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) to identify which deliverables provide evidence for launch. New product capabilities and release gates require approval.

| Package | Scope | Rows owned |
| --- | --- | --- |
| <a id="cw-01"></a>CW-01 | **Business, finance and tax operations** cover entity, banking, insurance, tax registration, bookkeeping, revenue recognition, refund and dispute runbooks, unit economics and margin reporting. | 1.3, 2.1, 2.3, 2.4, 2.5, 24.3 |
| <a id="cw-02"></a>CW-02 | **Legal, policy and market compliance** covers policies, market sign-off, consumer rules, IP and acceptable use, and the vendor and agreement register. | 3.1, 3.3, 3.4, 3.5, 3.6 |
| <a id="cw-03"></a>CW-03 | **Security engineering and vulnerability operations** cover threat review, untrusted-content defense, disclosure, the independent penetration testing proposal, the trust page and staff access. | 8.5, 16.1 to 16.5 |
| <a id="cw-04"></a>CW-04 | **Support operations** cover help content, channels and staffing, playbooks, support analytics and the support console. | 17.1 to 17.4, 18.2 |
| <a id="cw-05"></a>CW-05 | **Production operations** cover DNS and edge, capacity and spend, observability, on-call and incidents, the runbook library and breach response. | 15.5, 20.1 to 20.5 |
| <a id="cw-06"></a>CW-06 | **Brand, launch and growth** covers positioning, the claims register, SEO, launch materials, pilot recruitment and post-launch review. | 1.2, 1.5, 14.6 to 14.8, 25.1 |
| <a id="cw-07"></a>CW-07 | **Developer workflow** covers local setup, secrets and keys, CI checks, code and dependency quality, debugging and engineering documentation. | 4.8, 5.1 to 5.5 |
| <a id="cw-08"></a>CW-08 | **Quality and acceptance** covers test strategy and fixtures, regression suites, evaluation evidence, load testing, user acceptance and performance budgets. | 9.10, 11.7, 22.1 to 22.4 |
| <a id="cw-09"></a>CW-09 | **Frontend platform and accessibility** covers route inventory, visual foundations, shared controls, content states, the accessibility statement, and language and device coverage. | 9.1 to 9.3, 9.6 to 9.9 |
| <a id="cw-10"></a>CW-10 | **Data platform** covers the schema catalog, constraints and privileges, migrations and capacity, and file lifecycle. | 6.2, 6.8 to 6.10 |
| <a id="cw-11"></a>CW-11 | **Customer communications** covers transactional email, deliverability, status messages, release and policy notices, and lifecycle messaging. | 14.9, 19.1 to 19.4 |
| <a id="cw-12"></a>CW-12 | **Release engineering** covers hosted startup, deploy and rollback, release versioning and contract compatibility checks. | 4.7, 5.6 to 5.8 |

## Workload by owner

Rows owned counts the topics in this index. Open counts topics marked **Partial** or **To specify**. The counts describe assignments. Specs such as RS-011, RS-017, RS-018 and RS-019 can carry substantial engineering work across a few rows.

| Owner | Name | Rows owned | Open |
| --- | --- | ---: | ---: |
| [RS-001](docs/specs/v1.0/RS-001.md) | Production foundation | 6 | 3 |
| [RS-002](docs/specs/v1.0/RS-002.md) | Candidate identity and market eligibility | 6 | 3 |
| [RS-003](docs/specs/v1.0/RS-003.md) | Runtime configuration, policy and operator settings | 4 | 3 |
| [RS-004](docs/specs/v1.0/RS-004.md) | Privacy | 5 | 4 |
| [RS-005](docs/specs/v1.0/RS-005.md) | Checkout, the 30-day pass, provider events and settlement | 11 | 7 |
| [RS-006](docs/specs/v1.0/RS-006.md) | Public experience | 4 | 1 |
| [RS-007](docs/specs/v1.0/RS-007.md) | Free ATS checker | 3 | 1 |
| [RS-008](docs/specs/v1.0/RS-008.md) | Draft library | 4 | 1 |
| [RS-009](docs/specs/v1.0/RS-009.md) | Editor and templates | 3 | 1 |
| [RS-010](docs/specs/v1.0/RS-010.md) | Import | 3 | 2 |
| [RS-011](docs/specs/v1.0/RS-011.md) | Confirmed facts and evidence | 3 | 0 |
| [RS-012](docs/specs/v1.0/RS-012.md) | Pasted-job tailoring | 2 | 1 |
| [RS-013](docs/specs/v1.0/RS-013.md) | AI authorization and usage accounting | 5 | 2 |
| [RS-014](docs/specs/v1.0/RS-014.md) | Paid findings | 2 | 1 |
| [RS-015](docs/specs/v1.0/RS-015.md) | Assistant and shared editor actions | 4 | 1 |
| [RS-016](docs/specs/v1.0/RS-016.md) | GitHub analysis | 2 | 1 |
| [RS-017](docs/specs/v1.0/RS-017.md) | Validated export | 3 | 0 |
| [RS-018](docs/specs/v1.0/RS-018.md) | Read-only recovery and deletion | 2 | 1 |
| [RS-019](docs/specs/v1.0/RS-019.md) | Portable backup and restore | 2 | 1 |
| [RS-020](docs/specs/v1.0/RS-020.md) | Hosted disaster recovery and continuity | 4 | 3 |
| [RS-021](docs/specs/v1.0/RS-021.md) | Measurement and pilot tracking | 5 | 5 |
| [RS-022](docs/specs/v1.0/RS-022.md) | Release economics, roles and approvals | 6 | 2 |
| [CW-01](#cw-01) | Business, finance and tax operations | 6 | 6 |
| [CW-02](#cw-02) | Legal, policy and market compliance | 5 | 5 |
| [CW-03](#cw-03) | Security engineering and operations | 6 | 6 |
| [CW-04](#cw-04) | Support operations | 5 | 5 |
| [CW-05](#cw-05) | Production operations | 6 | 6 |
| [CW-06](#cw-06) | Brand, launch and growth | 6 | 6 |
| [CW-07](#cw-07) | Developer workflow | 6 | 5 |
| [CW-08](#cw-08) | Quality and acceptance | 6 | 4 |
| [CW-09](#cw-09) | Frontend platform and accessibility | 7 | 5 |
| [CW-10](#cw-10) | Data platform | 4 | 3 |
| [CW-11](#cw-11) | Customer communications | 5 | 5 |
| [CW-12](#cw-12) | Release engineering | 4 | 4 |
| Deferred | Owned by a later release | 5 | 0 |

## How the work moved between specs

The previous index cited RS-003 in 10 rows and RS-005 in 8. RS-008, RS-012 and RS-020 each appeared in one. The revised index assigns one delivery owner to each topic.

| Spec | Previous citations | Rows now owned | What moved |
| --- | --- | --- | --- |
| RS-003 | 10 | 4 | CW-07 takes the environment and secret workflow. CW-12 takes hosted startup. CW-05 takes DNS and edge. RS-013 takes prompt, model and budget qualification. RS-002 takes candidate settings. CW-08 takes test fixtures. RS-003 keeps the registry, flags for released capabilities, support access and operator tools, and supplies the shared policy interfaces. |
| RS-005 | 8 | 11 | Five payment-provider topics are candidates for the proposed RS-005B split. CW-01 tracks tax, bookkeeping and the refund runbook. RS-013 tracks usage accounting. |
| RS-022 | 5 | 6 | CW-01 takes the cost model. CW-03 takes staff access management. RS-022 covers definition, change control, role and approval operations, go/no-go, rollout and readiness. |
| RS-004 | 4 | 5 | CW-04 takes support and help. CW-02 takes policy drafting. RS-004 gains policy versioning, rights requests and consent records. |
| RS-006 | 5 | 4 | CW-06 takes SEO, launch materials and pilot recruitment. |
| RS-001 | 3 | 6 | RS-001 gains the shared API conventions, job infrastructure and typed client. CW-07 and CW-12 take deployment, CI and secret workflow topics. |
| RS-008 | 1 | 4 | RS-008 gains resume and revision data, the library API and cloud authority. |
| RS-012 | 1 | 2 | RS-012 gains fact-faithfulness evaluation for tailoring. |
| RS-020 | 1 | 4 | RS-020 gains rehearsal cadence, business continuity and wind-down. |
| RS-014, RS-016, RS-018 and RS-019 | 2 to 4 each | 2 each | The specs gain the finding catalog, repository limits, erasure propagation and restore edge cases, respectively. |

## Decision needed to split RS-005

[RS-005](docs/specs/v1.0/RS-005.md) stays accountable for checkout, pass rules, provider qualification and events, seller cutover and settlement. The PDF proposes grouping five topics under `RS-005B` because provider and settlement work needs different reviewers and test evidence. The proposed split covers [2.2](#topic-2-2), [6.6](#topic-6-6), [7.8](#topic-7-8), [12.6](#topic-12-6) and [13.1](#topic-13-1). The workload table counts all five under RS-005 while the proposal awaits approval.

CW-01 tracks the finance and dispute runbook in [2.5](#topic-2-5). RS-005 owns refund and grant mechanics in [12.5](#topic-12-5). RS-022 governs safety pauses through the RS-003 configuration contract.

## Revision notes

- Reordered 15 sections into 25, grouped into 11 parts in delivery order. Platform and data precede identity and design. Commerce precedes the public site. Trust, support and operations precede launch.
- Added an ID and one accountable owner to each topic.
- Split combined topics for the free checker and demo, account isolation and staff roles, library and import API operations, usage accounting and offers, accessibility and language, and ATS findings and exact-file delivery.
- Expanded 93 topic rows and four delivery checkpoints into 160 numbered topics and five delivery checkpoints through new topics and splits of existing topics.
- Of the 44 **To specify** topics, 41 are new. These are 1.4, 1.5, 2.1, 2.3, 3.2, 3.4 to 3.6, 4.4, 5.7, 6.11, 8.8, 8.10, 9.9, 10.2, 10.9, 10.13 to 10.15, 11.3, 13.1, 13.2, 13.4, 14.8, 14.9, 15.3 to 15.5, 16.4, 16.5, 17.3, 17.4, 18.2, 19.2, 19.4, 20.5, 21.3, 21.4, 22.3, 22.4 and 23.3. Rows 5.5, 16.3 and 19.3 retain that status from the previous index.
- New or split topics with existing sources include 8.9, 12.2, 12.5, 13.3, 20.4 and 24.2. For split topics, links follow the part they support.
- Later-release IDs such as RS-027, RS-035, RS-040, RS-041, RS-050 and RS-062 keep their existing [release assignments](SPEC-INDEX.md#releases). The sole proposed split uses the suffix RS-005B.
