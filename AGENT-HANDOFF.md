# Agent handoff

**Date:** 21 December 2026 (`2026-12-21`)
**Workspace:** `v1-development-handoff` (`https://github.com/Neumaan/reziai.git`)  
**Continuation Tracking Issue (GLM entrypoint):** [`#189 [CONTINUATION] Resume V1.0 development from RS-005 (GLM handoff)`](https://github.com/Neumaan/reziai/issues/189)  
**Remote baseline check:** `https://github.com/Neumaan/reziai.git` (`private: true`) was verified empty (`size: 0`, `0` refs/branches) prior to creating `v1-development-handoff`.  
**Topic 15.1 manifest baseline:** 107 workspace files (`apps/`, `packages/`, `scripts/`, root config and CI workflow; excluding `apps/web/prototype/`, build outputs, and `node_modules/`), SHA-256 `76032f84ef79e2cfb152e8d8d95bc4a7c10a53a2fae274010d00d98a2bf7cb7a` (captured prior to migration `.gitignore` and `AGENT-HANDOFF.md` updates).

This document enables a fresh coding session to resume implementation of Resume Studio V1.0 without repeating completed work or making unsupported assumptions. Follow [AGENTS.md](AGENTS.md), [RS-003](docs/specs/v1.0/RS-003.md), [V1.0.md](V1.0.md), and the [definition of done](EXECUTION-PLAN.md#definition-of-done) before planning or modifying any V1.0 feature.

---

## 1. Current project and release status

- **Product scope:** All 22 V1.0 specifications ([V1.0 review order](V1.0.md#v10-review-order)) and both frontend architecture decisions ([design.md](design.md#approved-decisions)) are approved. Local implementation is cleared under the [PRD approval checkpoint](PRD.md#open-questions). Deferred releases (`V1.1`, `V1.2`, `V1.3`, `V2.0`, `FUTURE.md`) are strictly out of scope.
- **Release status:** **Not launch-ready.** No external/hosted environment, live Clerk instance, Upstash instance, Dodo seller/merchant route, AI provider route, legal privacy copy, or accountable release-owner sign-off is verified yet. Checkout and production activation remain closed.

### Implementation status matrix

| Ticket / Slice | Status | Verified scope | Remaining open gates |
| --- | --- | --- | --- |
| [RS-001](docs/specs/v1.0/RS-001.md) · Production web foundation | **Locally + CI verified** | pnpm/Turborepo monorepo, Astro + React Cloudflare Workers, Fastify `/healthz`/`/readyz`, Drizzle migrations, startup validation, boundary checks, preserved prototype, and GitHub Actions `V1.0 verification` CI on `v1-development-handoff` ([local foundation evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-foundation-evidence)). | Isolated staging/production provider bindings, hosted deploy, rollback, supported-browser matrix. |
| [RS-002](docs/specs/v1.0/RS-002.md) · [Topic 8.1](docs/specs/commercial/part-c/08/8.1.md) | **Identity slice locally verified; eligibility slice proposed** | Clerk verification adapter, Fastify `/api/auth/session` & `/api/auth/account`, marketing gateway, stable `accounts`/`auth_identities` mapping under `resume_identity_runtime` and RLS, React auth shell ([local identity evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-identity-evidence)). Published market/adult eligibility enforcement is the proposed next prerequisite slice. | Hosted Clerk verification, Upstash production capacity/cost check, published market/age/guardian eligibility. |
| [RS-003](docs/specs/v1.0/RS-003.md) · [Topic 4.3](docs/specs/commercial/part-b/04/4.3.md) (`4.3.1`–`4.3.5`) | **Locally verified** | Shared typed runtime/draft/capability contract, atomic PostgreSQL publication/rollback/audit, version-specific `configuration.published` outbox delivery, `createPresentationCache` projection fencing, safe fallback ([publication](docs/v1.0/IMPLEMENTATION-READINESS.md#local-publication-and-first-activation-evidence) & [refresh evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-version-specific-refresh-and-cache-evidence)). | Hosted C5/C6, distributed cache delivery, operator UI, downstream feature consumers. |
| [RS-022](docs/specs/v1.0/RS-022.md) · [Topic 7.4](docs/specs/commercial/part-c/07/7.4.md) (`7.4.1`–`7.4.4`) | **Locally verified** | Scoped role-to-action policy, restricted bootstrap (`resume_governance_bootstrap`), durable assignments & single release-owner transfer, transaction-scoped authorization & deadlock recovery ([local governance evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-governance-evidence)). | Hosted first activation, hosted governance drills, staffed incident coverage, rollout/pause gates, release sign-off. |
| [RS-004](docs/specs/v1.0/RS-004.md) · [Topic 15.1](docs/specs/commercial/part-g/15/15.1.md) (`15.1.1`–`15.1.5`) | **Locally verified** (bounded slice) | Strict optional `privacy` config/draft/capability contract, append-only `consent_events` ledger under `resume_privacy_runtime` + RLS, protected `/api/privacy` & `/api/privacy/consent` API, gateway forwarding, `/app/settings/privacy` Worker/React UI, `admitOptionalAnalytics` + `privacyStore.admit`, governed publication/re-versioned rollback & outbox verification ([local privacy evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-privacy-controls-evidence)). | Legal notice/purpose/controller/retention inputs, hosted qualification, public `/privacy` pages, rights (`15.3`), retention/recovery/deletion (`15.2`, `RS-018`), support intake/attachments, analytics exporters (`RS-021`), AI disclosures (`RS-013`). |
| [RS-005](docs/specs/v1.0/RS-005.md)–[RS-021](docs/specs/v1.0/RS-021.md) | **Pending** | [RS-005](docs/specs/v1.0/RS-005.md) (`Topics 12.1`, `12.6`, `6.6`, `7.3`) follows the proposed RS-002 eligibility prerequisite; prototype at [apps/web/prototype](apps/web/prototype) holds legacy local editor behavior pending hosted migration. | Full design/spec slices, implementation, qualification, and acceptance evidence per ticket. |

---

## 2. Work completed during this session

Resumed from an interrupted Topic 15.1 run where checkpoints `15.1.1`, `15.1.2`, `15.1.4`, API contracts, Fastify privacy routes, gateway forwarding, and an unfinished `apps/web/src/privacy.tsx` existed on disk with typecheck errors and missing `15.1.3`/`15.1.5` wiring and tests:

1. **Completed and fixed React privacy settings UI & session routing:**
   - Fixed the TypeScript `never` narrowing failure in `newRequestId()`, added `503` unavailability transitions during grant/withdrawal (retaining the real withdrawal button and idempotent `requestId`), added explicit withdrawal-recorded confirmation when policy remains unavailable, and added a keyboard-accessible `Try again` reload control in the unavailable state.
   - Wired `<PrivacyScreen sessionId={sessionId} />` into `/app/settings/privacy` (`routes.privacySettings`) in `SessionAccess`, and added navigation links between Account settings, Workspace, and Privacy settings.
2. **Completed HTTP, gateway, and Worker test suites (`15.1.3`):**
   - Created Fastify privacy route integration tests covering auth/session/account/origin/Fetch Metadata/gateway enforcement, the distinct `privacy` CSRF action, strict JSON parsing and size limits, `409` (`stale_policy`, `idempotency_conflict`), `429` (`Retry-After`), abort deadlines, store outages without driver leaks, withdrawal during policy unavailability, private security headers, and redacted outcome reporting.
   - Added privacy forwarding, validation, header, `409`, and `429` tests to the marketing gateway suite and `/app/settings/privacy` `GET`/`HEAD`/`POST` gating + closed public route tests to the workspace Worker suite.
3. **Completed PostgreSQL lifecycle, migration, deadlock, and race tests (`15.1.2`, `15.1.4`, `15.1.5`):**
   - Added governance/bootstrap role isolation assertions on `consent_events` and `privacy_access.*`, a real PostgreSQL `40P01` deadlock recovery test, a full Fastify-to-PostgreSQL test covering privacy publication, redacted audit/history checks, revoked-qualification rollback denial, re-versioned rollback non-revival, unrelated presentation preservation, concurrent grant/publication races, immediate post-withdrawal admission denial, unchanged `OutboxDelivery` + `createPublicationPresentationRefresh` recovery/dead-letter checks, and a `0004`→`0005` migration upgrade + idempotent replay test against a disposable PostgreSQL database.
4. **Verified built browser accessibility and ran full workspace verification:**
   - Verified `pnpm check`, `rezi-resume-editor` tests, PostgreSQL tests, `pnpm audit --prod --json`, and a headless Chromium + `axe-core` suite across `390×844` and `1440×900` viewports.
5. **Updated all progress, coverage, spec, readiness, and index documents:**
   - Recorded verified evidence and explicit retained open gates across all tracking documents without marking hosted or legal gates complete.
6. **Completed RS-005 dependency-readiness assessment & prepared Git migration:**
   - Verified `RS-005` (`Topics 12.1`, `12.6`, `6.6`, `7.3`) is locally dependency-ready; confirmed `Topic 3.2` and remaining `RS-004` topics (`15.2`–`15.4`, public pages, support, telemetry exporters) do not block isolated local `RS-005` work, while flagging two local prerequisites to scope (`RS-002` market/adult-eligibility runtime enforcement over existing `accounts.market` / `accounts.adult_attested_at` columns, and extending `packages/db/src/governance.ts` + `packages/config` beyond the strict `next.source.catalog.id === state.published.source.catalog.id` rollback guard for catalog + seller cutover).
   - Tightened `.gitignore` exclusions (DB files, logs, temp directories, `.tsbuildinfo`, Playwright/coverage outputs while keeping `packages/db/migrations/*.sql` tracked), audited tracked files for secrets/unwanted artifacts, initialized Git (`--object-format=sha256`) on branch `v1-development-handoff`, and pushed to `https://github.com/Neumaan/reziai.git`.
7. **Resolved remote GitHub Actions CI (`V1.0 verification`) failures:**
   - Diagnosed and fixed three fresh-runner mismatches surfaced after migration: (a) `actions/checkout@v5` initialized SHA-1 on a SHA-256 remote repository — added `GIT_DEFAULT_HASH: sha256` to checkout env in [.github/workflows/ci.yml](.github/workflows/ci.yml); (b) `@resume-studio/marketing#typecheck` invoked `wrangler types .astro/worker-configuration.d.ts` before `.astro/` existed — prepended `ASTRO_TELEMETRY_DISABLED=1 astro sync &&` in [apps/marketing/package.json](apps/marketing/package.json); and (c) dynamic PostgreSQL test roles in [packages/db/tests/governance.test.ts](packages/db/tests/governance.test.ts), [packages/db/tests/privacy.test.ts](packages/db/tests/privacy.test.ts), and [packages/db/tests/publication.test.ts](packages/db/tests/publication.test.ts) lacked fixture passwords required under Docker `postgres:16.16` `scram-sha-256` authentication — aligned them with `packages/db/tests/postgres.test.ts` (`password 'fixture-runtime'`).
   - Verified green GitHub Actions CI run [`50626674366`](https://github.com/Neumaan/reziai/actions/runs/50626674366) on commit `8c6c38f0e024a05e18fba739439c47756fb51498bddd67cee8869ea15fa07ace` and run [`50626987210`](https://github.com/Neumaan/reziai/actions/runs/50626987210) on commit `5612150bd611d986c0ea1d796008da6191a19a885bebd4673c89e72e33774e26`.
8. **Prepared GitHub Issues-driven development backlog & GLM handoff:**
   - Synchronized `64` structured labels and `189` GitHub Issues in `Neumaan/reziai`: `22` open parent RS tracking issues (`#1`–`#22`), `152` open active commercial topic issues (`#23`–`#174`; excluding all `8` inactive/deferred skeletons `6.12`, `10.16`, `12.7`, `14.10`, `16.4`, `18.2`, `21.4`, `25.2`), `14` closed locally-verified implementation checkpoint issues (`4.3.1`–`4.3.5` `#175`–`#179`, `7.4.1`–`7.4.4` `#180`–`#183`, `15.1.1`–`15.1.5` `#184`–`#188`), and `1` open Continuation Tracking issue ([`#189`](https://github.com/Neumaan/reziai/issues/189)) with `102` sub-issue links and `94` `blockedBy` dependency links.
   - Recorded issue numbers and URLs back into `V1.0.md`, `COMMERCIAL-SAAS-INDEX.md`, `docs/v1.0/IMPLEMENTATION-TICKETS.md`, all `22` `docs/specs/v1.0/RS-*.md` headers, and all `152` active `docs/specs/commercial/` topic specs.
9. **Completed documentation reconciliation and reproducible Topic 15.1 benchmarks (21 December 2026):**
   - Removed stale pre-approval prose from [Topic 15.1](docs/specs/commercial/part-g/15/15.1.md), clarified the Topic 15.1 browser check as an out-of-repository headless Chromium + `axe-core` harness with mocked `/api/privacy*` responses in [readiness](docs/v1.0/IMPLEMENTATION-READINESS.md) and [tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md), and refreshed the [commercial index](COMMERCIAL-SAAS-INDEX.md) intro to list locally verified Topics `8.1`, `4.3`, `7.4` and `15.1`.
   - Added [packages/config/bench/privacy.ts](packages/config/bench/privacy.ts) following the existing `packages/config/bench/runtime.ts` style and added PostgreSQL `privacyStore` read/admission latency and contention diagnostics to [packages/db/tests/privacy.test.ts](packages/db/tests/privacy.test.ts). Recorded local baselines in [readiness](docs/v1.0/IMPLEMENTATION-READINESS.md#privacy-controls-benchmarks) and [coverage](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-004) without inventing acceptance thresholds.
   - Re-ran `pnpm check` (`9` typechecks, `56` tests, `4` builds), `TEST_DATABASE_URL=... pnpm --filter @resume-studio/db test:postgres` (`24` pass), `pnpm audit --prod --json` (zero production advisories) and both privacy benchmarks on Node `22.24.0` / PostgreSQL `16.16`.
10. **Identified the smallest dependency-ready RS-002 eligibility slice (awaiting approval):**
   - [Topic 8.1 · Signup and candidate eligibility](docs/specs/commercial/part-c/08/8.1.md) ([#75](https://github.com/Neumaan/reziai/issues/75)) is the only active RS-002 topic that owns market, age and guardian eligibility. Its identity half is locally verified; published adult market eligibility enforcement is the smallest next prerequisite before RS-005. Draft scope, dependencies, configuration ownership, acceptance, security and exclusions are recorded in Section 11 and await explicit approval before any specification or code changes.

---

## 3. Exact files created or modified

### Application, contract, database, and test files (Topic 15.1)

| File | Action | Why |
| --- | --- | --- |
| [packages/config/src/privacy-policy.ts](packages/config/src/privacy-policy.ts) | Created (earlier in Topic 15.1) | Defines strict `privacyPolicySchema` and `privacyDraftValuesSchema` (`optional-analytics` only, `explicit-opt-in`, `denied` default, `immediate` withdrawal, 16 KiB plain-text notice rejecting `<`/`>` and control chars). |
| [packages/config/src/privacy.ts](packages/config/src/privacy.ts) | Created (earlier in Topic 15.1) | Defines `telemetryMetadataSchema`, `optionalAnalyticsCandidateSchema`, and pure `admitOptionalAnalytics()` per-operation guard. |
| [packages/config/src/capabilities.ts](packages/config/src/capabilities.ts) | Modified (earlier in Topic 15.1) | Adds `privacy` to `settingsSections` and registers `privacy.controls` (`server`, depends on `identity.session`). |
| [packages/config/src/routes.ts](packages/config/src/routes.ts) | Modified (earlier in Topic 15.1) | Adds `privacy: '/api/privacy'`, `privacyConsent: '/api/privacy/consent'`, `privacySettings: '/app/settings/privacy'`, and updates `isAuthApiPath()` / `isAuthShellPath()`. |
| [packages/config/src/runtime.ts](packages/config/src/runtime.ts) | Modified (earlier in Topic 15.1) | Adds optional `privacy` section, `decodeRuntimeForRead()` privacy isolation, `privacyEligibility()`, and `localPrivacyQualification`. |
| [packages/config/src/draft.ts](packages/config/src/draft.ts) | Modified (earlier in Topic 15.1) | Integrates `privacy` draft validation, capability effects, and changed-section versioning in `versionDraftPolicies()`. |
| [packages/config/tests/privacy-fixture.ts](packages/config/tests/privacy-fixture.ts), [packages/config/tests/privacy.test.ts](packages/config/tests/privacy.test.ts), [packages/config/tests/draft.test.ts](packages/config/tests/draft.test.ts) | Created / Modified (earlier in Topic 15.1) | Synthetic test fixtures and unit tests for `15.1.1` and `15.1.4` pure admission guard. |
| [packages/api-contract/src/privacy.ts](packages/api-contract/src/privacy.ts) | Created | Strict oRPC/Zod contracts for `GET /api/privacy` (`privacyView`), `POST /api/privacy/consent` (`consentInput`, `consentReceipt`), and `privacyError` union (`stale_policy`, `idempotency_conflict`). |
| [packages/api-contract/src/auth.ts](packages/api-contract/src/auth.ts) | Modified | Adds `authIngress.privacy` (`'privacy'`) and `authIngress.privacyBodyLimit` (`1024`). |
| [packages/db/migrations/0005_privacy_consent.sql](packages/db/migrations/0005_privacy_consent.sql) | Created (earlier in Topic 15.1) | Adds `consent_events` table, `resume_privacy_runtime` NOLOGIN role, RLS policy, append-only triggers, and `SECURITY DEFINER` `privacy_access` functions. |
| [packages/db/src/schema.ts](packages/db/src/schema.ts) | Modified (earlier in Topic 15.1) | Adds Drizzle `consentEvents` table definition. |
| [packages/db/src/privacy.ts](packages/db/src/privacy.ts) | Created / Refined | Implements `createPrivacyStore()` (`checkReadiness`, `read`, `grant`, `withdraw`, `admit`) with `PrivacyError` and `scopeTransaction`. |
| [packages/db/src/publication.ts](packages/db/src/publication.ts), [packages/db/src/governance.ts](packages/db/src/governance.ts) | Modified (earlier in Topic 15.1) | Isolates privacy on read, locks `privacy-controls.1` qualification, enforces `privacy` qualification and re-versioning on rollback. |
| [packages/db/tests/privacy.test.ts](packages/db/tests/privacy.test.ts) | Created / Expanded this session | Tests `15.1.2`, `15.1.4`, and `15.1.5` against PostgreSQL 16.16 (isolation, append-only, concurrency, timeout/deadlock rollback, unavailable-policy withdrawal, Fastify-to-DB publish/re-versioned rollback/outbox/races, `0004`→`0005` upgrade & replay), plus local `privacyStore` read/admission latency and contention diagnostics. |
| [packages/config/bench/privacy.ts](packages/config/bench/privacy.ts) | Created this session | Reproducible in-memory Topic 15.1 privacy benchmark (policy parse, scoped read, draft validation, admission allow/deny/prohibited metadata) with 5,000 warmups and 20,000 samples per case and no acceptance threshold. |
| [apps/api/src/auth.ts](apps/api/src/auth.ts) | Modified | Extends `authenticatedHandler()` with `'privacy'` mode, `authIngress.privacy` CSRF header, and `consentInput` body validation. |
| [apps/api/src/privacy.ts](apps/api/src/privacy.ts) | Created | Registers `GET /api/privacy` and `POST /api/privacy/consent` with `checkReadiness()`, `no-store`/`noindex`/`CSP` headers, and `PrivacyError` mapping. |
| [apps/api/src/app.ts](apps/api/src/app.ts) | Modified | Wires optional `privacy` store in `createApi()` for `test`/`development` environments only, passing `governance?.readPublishedRuntime`. |
| [apps/api/tests/privacy.test.ts](apps/api/tests/privacy.test.ts) | Created this session | Tests `15.1.3` Fastify security, CSRF, validation, conflicts, `429`, timeouts, outages, unavailable withdrawal, and redacted telemetry. |
| [apps/marketing/src/auth-gateway.ts](apps/marketing/src/auth-gateway.ts) | Modified | Forwards `/api/privacy` and `/api/privacy/consent` with cookie filtering, `authIngress.privacy` CSRF enforcement, and strict response parsing. |
| [apps/marketing/tests/auth-gateway.test.ts](apps/marketing/tests/auth-gateway.test.ts) | Modified this session | Tests gateway forwarding, header/CSRF/body validation, `409`, and `429` handling for privacy endpoints. |
| [apps/web/src/privacy.tsx](apps/web/src/privacy.tsx) | Created / Fixed this session | Implements accessible `PrivacyScreen` with session-generation race guards, literal notice text rendering, `503` withdrawal support, and all required UI states. |
| [apps/web/src/auth.tsx](apps/web/src/auth.tsx) | Modified this session | Renders `<PrivacyScreen sessionId={sessionId} />` on `/app/settings/privacy` and links privacy settings from account/verified screens. |
| [apps/web/tests/worker.test.ts](apps/web/tests/worker.test.ts) | Modified this session | Tests Worker `/app/settings/privacy` `GET`/`HEAD`/`POST` gating, disabled `503`, and closed public routes. |

### Documentation files updated this session

| File | Why |
| --- | --- |
| [docs/specs/commercial/part-g/15/15.1.md](docs/specs/commercial/part-g/15/15.1.md) | Updated spec status and implementation status to locally verified bounded slice, linking readiness and ticket evidence; removed stale pre-approval wording on 21 December 2026. |
| [docs/v1.0/CONFIGURATION-COVERAGE.md](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-004) | Updated `RS-004` coverage row with implemented consumers, safeguards, local evidence, and retained open gates. |
| [docs/v1.0/IMPLEMENTATION-TICKETS.md](docs/v1.0/IMPLEMENTATION-TICKETS.md#rs-004-topic-151) | Updated `RS-004` progress, ticket summary, and checkpoints `15.1.1`–`15.1.5` to `Locally verified`. |
| [docs/v1.0/IMPLEMENTATION-READINESS.md](docs/v1.0/IMPLEMENTATION-READINESS.md#local-privacy-controls-evidence) | Added `Local privacy controls evidence` table with exact commands, counts, digest, schema/policy versions, and open external gates. |
| [COMMERCIAL-SAAS-INDEX.md](COMMERCIAL-SAAS-INDEX.md#topic-15-1) | Updated Topic `15.1` row with local verification status and link to readiness evidence. |
| [docs/specs/commercial/README.md](docs/specs/commercial/README.md) | Updated commercial delivery baseline paragraph beyond `4.3.4`/`4.3.5` to include locally verified `15.1` and point to `RS-005` next. |
| [README.md](README.md) | Updated `Current state` summary paragraph to include `RS-004` Topic `15.1` local verification. |
| [.gitignore](.gitignore) | Tightened repository ignore rules for local DB files, logs, temporary folders, `.tsbuildinfo`, and Playwright/coverage outputs while keeping tracked `.sql` migrations included. |
| [.github/workflows/ci.yml](.github/workflows/ci.yml) | Set `GIT_DEFAULT_HASH: sha256` on `actions/checkout@v5` so the runner initializes a SHA-256 repository matching `Neumaan/reziai`. |
| [apps/marketing/package.json](apps/marketing/package.json) | Prefixed `typecheck` with `ASTRO_TELEMETRY_DISABLED=1 astro sync &&` so `.astro/` exists before `wrangler types .astro/worker-configuration.d.ts` on fresh checkouts. |
| [packages/db/tests/governance.test.ts](packages/db/tests/governance.test.ts), [packages/db/tests/privacy.test.ts](packages/db/tests/privacy.test.ts), [packages/db/tests/publication.test.ts](packages/db/tests/publication.test.ts) | Assigned `password 'fixture-runtime'` to dynamic test login roles and `url.password = 'fixture-runtime'` so `test:postgres` passes under `scram-sha-256` PostgreSQL auth in CI. |
| [docs/v1.0/IMPLEMENTATION-READINESS.md](docs/v1.0/IMPLEMENTATION-READINESS.md) | Recorded verified GitHub Actions CI run `50626674366` and `Neumaan/reziai` (`v1-development-handoff`) status while retaining open hosted/external gates. |
| [AGENT-HANDOFF.md](AGENT-HANDOFF.md) | Created and updated this persistent handoff record with Topic 15.1 evidence, RS-005 readiness analysis, pending decisions, `v1-development-handoff` Git migration status, and verified CI run `50626674366`; updated 21 December 2026 with completed reconciliations, benchmarks and the proposed RS-002 eligibility slice. |

---

## 4. Architectural decisions and rationale

- **Single shared `privacy` policy section in `RS-003`:** Privacy policy lives inside `RuntimeSnapshot.policies.privacy` ([packages/config/src/runtime.ts](packages/config/src/runtime.ts)) rather than a separate privacy config table or local fallback. It is optional in `policiesSchema` solely so legacy fixtures without `privacy` parse; consumers fail closed (`503` / denied) when absent or unqualified.
- **Read-time isolation for withdrawal safety:** `decodeRuntimeForRead()` and `readRuntime()` isolate `privacy` decode/qualification failures so a missing, malformed, or revoked `privacy` section disables `read`/`grant`/`admit` while preserving `identity.session`, allowing verified accounts to withdraw consent at any time.
- **Append-only ledger separate from configuration:** `consent_events` ([packages/db/migrations/0005_privacy_consent.sql](packages/db/migrations/0005_privacy_consent.sql)) is application state under a dedicated `resume_privacy_runtime` NOLOGIN role + RLS (`resume_studio.account_id`) + `SECURITY DEFINER` functions in `privacy_access` (`SET search_path = pg_catalog, pg_temp`). Governance/bootstrap/identity roles have zero table or function access to consent rows, and privacy runtime cannot read `accounts`, `settings_versions`, `config_publications`, `operator_actions`, or `outbox_events` directly.
- **Re-versioned rollback & historical replay safety:** `rollbackSettings()` ([packages/db/src/governance.ts](packages/db/src/governance.ts)) validates current `privacy` qualification before rolling back and assigns a fresh `randomUUID()` `privacy.version` whenever `privacy` content changes, so prior grants never silently revive. Replaying an older `requestId` returns the historical `ConsentReceipt` without inserting rows or altering latest state; effective consent always comes from the highest `account_revision`.
- **Distinct CSRF action & private-only projection:** Privacy mutations use `x-resume-auth-action: privacy` (`authIngress.privacy`) rather than `setup` or `governance`. Privacy never enters `presentationProjection` or public routes; browser clients load it solely via authenticated `GET /api/privacy` under `no-store`.
- **Test/development HTTP gate (`app.ts` & `server.ts`):** `createApi()` accepts `privacy` only for `test` or `development` environments (matching `governance` test gating), and [apps/api/src/server.ts](apps/api/src/server.ts) does not yet wire `governance` or `privacy` into standalone startup until hosted `RS-003`/`RS-022`/`RS-004` qualification lands.

---

## 5. Existing configuration contracts and critical invariants

1. **No local policy defaults, feature env reads, or client secrets:** Enforced by [scripts/boundaries.test.mjs](scripts/boundaries.test.mjs). Only `apps/api/src/server.ts`, `apps/api/scripts/migrate.ts`, and `packages/db/tests/settings.ts` may read `process.env`; browser code in `apps/web/src/` must never import server config (`deployment`, `auth-policy`, `runtime`, `draft`, `capabilities`, `governance`), DB/auth/rate-limit packages, or `apps/web/prototype/`.
2. **Startup deployment validation (`packages/config/src/deployment.ts`):** `APP_ENVIRONMENT` (`development | test | staging | production`) enforces loopback origins/DB in local environments and HTTPS + `sslmode=verify-full` + `.upstash.io` in hosted environments; `AUTH_MODE=verification` is forbidden in `production`.
3. **Consistent PostgreSQL lock order:** `resume-studio:configuration:<env>` advisory lock (exclusive for publish/rollback/bootstrap, shared for consent/read/admission) -> `accounts` (`FOR SHARE`) -> `auth_identities` (`FOR SHARE`) -> per-account consent lock (`resume-studio:privacy:consent:<accountId>`). Never invert this order.
4. **Pure + DB admission invariants:** `admitOptionalAnalytics()` ([packages/config/src/privacy.ts](packages/config/src/privacy.ts)) accepts only `purpose: 'optional-analytics'` and flat `metadata` (`surface`, `outcome`, optional `count` `1..100`, `durationMs` `0..600000`). `privacyStore.admit()` reads current publication, qualification, and latest consent per call with zero cache reuse.
5. **Preserved prototype isolation:** Keep [apps/web/prototype](apps/web/prototype) untouched (`resume-studio-prototype-v1` storage key, `VITE_REZI_ASSISTANT_URL`) until its features are migrated to hosted V1.0 routes.

---

## 6. Test commands, actual results, and verification evidence

All commands below were executed on **21 December 2026** after the final documentation and benchmark edits (Node `22.24.0` from `/home/oem/.nvm/versions/node/v22.24.0/bin` with corepack-activated `pnpm 10.33.4`; PostgreSQL `16.16` ran from `/tmp/rezi-toolchain/postgres/usr/lib/postgresql/16/bin` with `LD_LIBRARY_PATH=/tmp/rezi-toolchain/postgres/usr/lib/x86_64-linux-gnu` on `127.0.0.1:54329` / database `resume_studio_topic151`).

| Check | Command | Actual result |
| --- | --- | --- |
| Workspace typecheck, unit/boundary tests & builds | `pnpm check` | **Passed** (`9` typecheck tasks, `56` tests across `config`: 24, `rezi-resume-editor`: 8, `auth`: 8, `api`: 7, `web`: 4, `marketing`: 3, `scripts/boundaries.test.mjs`: 2; `4` builds: `rezi-resume-editor`, `@resume-studio/web`, `@resume-studio/marketing`, `@resume-studio/api`; exit `0`). |
| Isolated prototype tests | `pnpm --filter rezi-resume-editor test` | **Passed** (`8` tests, `8` pass, `0` fail). |
| PostgreSQL integration, migration, RLS, deadlock & lifecycle suite | `TEST_DATABASE_URL=postgresql://oem@127.0.0.1:54329/resume_studio_topic151 pnpm --filter @resume-studio/db test:postgres` | **Passed** (`24` tests, `24` pass, `0` fail across `governance.test.ts`, `postgres.test.ts`, `privacy.test.ts`, `publication.test.ts`). |
| Production dependency audit | `pnpm audit --prod --json` | **Passed** (`0` advisories across `579` production dependencies). |
| Remote GitHub Actions CI (`V1.0 verification`, run `50626674366`) | [`gh run watch 50626674366`](https://github.com/Neumaan/reziai/actions/runs/50626674366) | **Passed** on commit `8c6c38f0e024a05e18fba739439c47756fb51498bddd67cee8869ea15fa07ace` (`ubuntu-latest`, Node `22.24.0`, pnpm `10.33.4`, `postgres:16.16`): checkout (`GIT_DEFAULT_HASH=sha256`), `pnpm install --frozen-lockfile`, `pnpm check` (`9` typechecks, `6` workspace test tasks + boundaries, `4` builds), and `test:postgres` (`24` tests, `24` pass, `0` fail). |
| Browser & `axe-core` verification (`390×844` and `1440×900`) | `node --disable-warning=ExperimentalWarning .../scratch/check-privacy-browser.mjs` (out-of-repository harness; mocked `/api/privacy*`) | **Passed** at both viewports: Worker `/app/settings/privacy` `GET`/`HEAD` `200` + private headers, `POST` `405`, `503` disabled shell, closed `/privacy`/`/terms`/`/help` (`404`), built JS bundle secret/boundary check, keyboard activation, literal `<script>alert(1)</script>` text check, session-change stale-response guard, all `PrivacyScreen` states, and `0` `axe-core` violations. |
| Privacy config benchmark | `node --disable-warning=ExperimentalWarning packages/config/bench/privacy.ts` | **Passed** (`20,000` samples/case after `5,000` warmups; policy parse p50/p95/p99 `1.76/3.54/6.74 µs`, scoped runtime read `14.35/24.28/36.95 µs`, draft validation `25.32/43.92/79.94 µs`, grant admission `0.64/0.77/1.19 µs`, withdrawal denial `0.69/0.91/1.63 µs`, prohibited metadata rejection `0.54/1.74/3.38 µs`). |
| Privacy PostgreSQL latency benchmark | `TEST_DATABASE_URL=postgresql://oem@127.0.0.1:54329/resume_studio_topic151 pnpm --filter @resume-studio/db test:postgres` (privacy diagnostics) | **Passed** (`100` sequential samples per read/admission case, `48` samples at `24` in flight; view read p50/p95/p99 `2.66/4.13/5.08 ms`, granted admission `2.71/4.60/5.61 ms`, withdrawal denial `2.35/3.69/4.25 ms`, contention `22.87/31.30/32.40 ms`; no pass threshold defined). |

---

## 7. Incomplete implementations and unresolved blockers

- **Not yet started in code (V1.0 Phases 2–6):**
  - `RS-005` (`Verified checkout and 30-day pass` — catalog offers, seller/route contracts, checkout session, Dodo event ingress/reconciliation, one-active-pass entitlement ledger, `withCurrentOwner` seller cutover).
  - `RS-008` (`Draft Library, cloud sync, version history`), `RS-011` (`Confirmed facts & claim integrity`), `RS-009` (`Hosted editor/templates`), `RS-010` (`Import & handoff`), `RS-012` (`Job tailoring`), `RS-013`–`RS-016` (`AI gateway, paid ATS, assistant, GitHub analysis`), `RS-017` (`Validated PDF/DOCX export`), `RS-018`–`RS-020` (`Recovery/deletion, portable ZIP, DR`), `RS-021` (`Measurement & telemetry exporters`).
  - Remaining `RS-004` work: public privacy/terms/help routes, candidate support intake + attachments, rights request workflow (`15.3`), retention/erasure workflows (`15.2`, `RS-018`), analytics exporter consumption (`RS-021`), and hosted AI disclosures (`RS-013`).
  - Standalone `apps/api/src/server.ts` runtime wiring for PostgreSQL publication (`governance`) and `privacy` routes (currently wired in `createApi()` for `test`/`development` compositions only).
- **External blockers (require product-owner / infrastructure inputs):**
  - Isolated hosted environments (Cloudflare Workers, Render, Neon/PostgreSQL, Clerk, Upstash, Infisical, Dodo, AI providers, Inngest, Brevo, R2, PostHog) and production CI/deploy pipelines (Git remote `https://github.com/Neumaan/reziai.git` now holds the `v1-development-handoff` branch; `main` and deploy workflows remain inactive).
  - Legal notice copy, lawful bases, retention periods, controller/processor identities, market/age approvals, KYC-verified India seller + bank route, 60-case independent ATS evaluations, and multilingual renderer qualification.
- **Pending approval (no implementation until approved):**
  1. **RS-002 Topic 8.1 published market/adult eligibility slice:** Approve the bounded adult-only eligibility prerequisite described in Section 11 before editing specifications or code. It stays under RS-002 and precedes RS-005. No commercial topic consolidation; preserve RS-003 ordinary rollback restrictions and dedicated seller-transition authorization; keep purchase policy acceptance under RS-004 Topic 3.2 via an optional/nullable isolated-test seam only where missing required acceptance can never authorize real purchases; optional analytics consent is never required for checkout or entitlement.
- **Resolved cleanup (21 December 2026):** Topic 15.1 pre-approval wording, browser-harness clarification, commercial index verified-topic list, and reproducible Topic 15.1 config/PostgreSQL benchmarks are complete.
- **Blocked local delivery:** GitHub CLI account `Bijewar` has an invalid token (`gh auth status` fails; `git ls-remote` cannot authenticate). Local commits are preserved on `v1-development-handoff`; pushing and remote CI verification wait for `gh auth login -h github.com`.

---

## 8. Known bugs, risks, and technical debt

- **Local verification harness vs live hosted Clerk JS in `PrivacyScreen`:** In browser testing, Worker shell routing (`apps/web/worker.ts`) was tested directly on the built `apps/web/dist`, while `PrivacyScreen` states were exercised via an ephemeral React+CSS harness (`check-privacy-browser.mjs`) with mocked `/api/privacy*` responses because live Clerk Frontend API (`*.clerk.accounts.dev`) requires real hosted Clerk credentials/network access. Full live Clerk-to-Fastify browser journey remains due under hosted Topic 8.1 qualification.
- **Standalone server startup:** `apps/api/src/server.ts` still uses `verificationRuntimeFixture` for auth and does not instantiate `createPublicationGovernance` or `createPrivacyStore`. Do not deploy `server.ts` for production settings/privacy until hosted qualification and `server.ts` publication wiring are implemented and tested.
- **Prototype bundle chunk warning:** `rezi-resume-editor` (`apps/web/prototype`) retains its pre-existing Vite >500 kB chunk warning for `pdf-*.js` (`1,738.13 kB`), tracked since foundation baseline.
- **Leftover local Postgres / tmp logs:** `/tmp/rezi-toolchain/postgres` may still be running locally on `127.0.0.1:54329` with `pg-data` in `/tmp/rezi-toolchain/pg-data`. Use `TEST_DATABASE_URL=postgresql://oem@127.0.0.1:54329/resume_studio_topic151` or a fresh disposable DB when running `test:postgres`.

---

## 9. Pending external integrations and qualification requirements

Before enabling any hosted/staging/production capabilities:
1. Establish Infisical secret management, branch protection/CI secrets, and isolated staging/production bindings (`RS-001`, `4.2`; private remote `https://github.com/Neumaan/reziai.git` now initialized with `v1-development-handoff`).
2. Qualify live Clerk instance (invite-only mode, JWT keys, latency/rate limits) and Upstash Redis (`RS-002` hosted Topic 8.1).
3. Qualify hosted C5 publication/first-activation, `RS-022` founder/release-owner assignments, and hosted C6 distributed cache refresh (`RS-003`, `RS-022`).
4. Obtain approved legal privacy notices, lawful bases, retention schedules, and processor/transfer reviews (`RS-004`, Part A Section 3).
5. Qualify India founder seller KYC, Dodo live/sandbox payment & refund routes, and INR bank settlement (`RS-005`, `12.6`).
6. Complete 60-case independent public & paid English ATS reviews (`RS-007`, `RS-014`), AI provider/prompt evaluations (`RS-013`, `RS-015`), GitHub analysis checks (`RS-016`), multilingual PDF/DOCX matrix (`RS-017`), ZIP benchmarks (`RS-019`), and real DR restore/reconciliation drills (`RS-020`).

---

## 10. Security, privacy, and production activation restrictions

- **Zero secrets in repo or handoff:** Keep `CLERK_SECRET_KEY`, `AUTH_GATEWAY_SECRET`, `UPSTASH_REDIS_REST_TOKEN`, `DATABASE_URL`, and provider keys out of repository files, fixtures, and client projections.
- **Fail-closed privacy & capability gates:** Missing/unqualified `privacy` capability (`privacy.controls`) or missing `privacy` section returns `503 unavailable` on `GET /api/privacy` and `POST /api/privacy/consent` (grants), while **withdrawal still commits** for verified active accounts.
- **Strict data boundaries:** Never log cookies, tokens, account IDs, notice text, consent history, IPs, or candidate metadata in operational logs. `admitOptionalAnalytics` never authorizes hosted AI, marketing, or support.
- **Production activation restrictions:** `RS-003` and `RS-022` forbid fixture authority in `production`, forbid `AUTH_MODE=verification` in `production`, and require release-owner approval on the [release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md#release-checklist) before opening checkout or public signup.

---

## 11. Exact next task (awaiting approval)

**Awaiting explicit approval — do not author specifications or modify code yet:** [RS-002 · Candidate identity and market eligibility](docs/specs/v1.0/RS-002.md) / [Topic 8.1 · Signup and candidate eligibility](docs/specs/commercial/part-c/08/8.1.md) ([GitHub #75](https://github.com/Neumaan/reziai/issues/75)). This is the smallest dependency-ready individual RS-002 eligibility topic and must land as a separate prerequisite before [RS-005](docs/specs/v1.0/RS-005.md). Its identity half is already locally verified; the remaining adult market/age eligibility enforcement is not.

- **Proposed bounded scope:**
  1. Extend the shared `packages/config` runtime/draft/capability contract under RS-003 publication with a strict, versioned eligibility policy: allowed markets, minimum adult age/approved evidence reference, explicit adult path, and candidate-operation access. Default to zero production admissions; only synthetic nonproduction fixtures until hosted market/age/legal qualifications exist.
  2. Extend the restricted identity/account path to evaluate current published eligibility against the verified account's persisted `market` and `adult_attested_at` (plus only the minimum policy/evidence reference needed by the approved standard), rechecked on every protected request and transactionally around writes. Include one minimal authenticated, CSRF/Origin/gateway-protected eligibility attestation operation for the adult path; no inference from IP, locale, email or Clerk profile.
  3. Surface coarse outcomes through the existing auth/session/account boundary and closed access-state shell (`eligible adult`, `eligibility required`, `unavailable market or audience`, stale/unavailable policy), denying protected candidate work when eligibility cannot be established while keeping sign-in/sign-out and privacy withdrawal/recovery identity routes available. Expose a reusable server-side eligibility decision for RS-005 and later consumers without implementing those consumers here.
  4. Add only the minimal migration/functions needed over existing `accounts.market` / `accounts.adult_attested_at` (and if required, policy/evidence reference columns) with a restricted runtime role, RLS, locked `search_path`, role isolation and upgrade/replay coverage.
- **Dependencies:** Locally verified RS-001 foundation, RS-002 Topic 8.1 identity slice, RS-003 Topic 4.3 shared configuration/publication contract (and its Topic 7.4 governance authorization seam); existing `accounts.market` / `accounts.adult_attested_at` schema. Hosted Clerk, qualified market/age approvals, legal/privacy review and processor qualification remain external release gates.
- **Configuration ownership:** RS-002 owns eligibility policy values, age/market/evidence semantics, qualifications and operation gates. RS-003 owns the typed schema, draft validation, publication, audit, rollback and outbox/cache behavior. RS-022 owns scoped authorization and owner approval. RS-001 owns deployment bindings. RS-004 owns privacy notices/consent and never gates checkout or entitlement on optional analytics consent. No local policy defaults, direct feature environment reads, duplicate stores or deferred feature flags.
- **Acceptance criteria:**
  - Shared schema/draft tests reject unknown/unsupported markets and age paths, invalid environment or capability references, guardian-enabled policies in this slice, malformed/missing evidence references, stale bases and insufficient publish permissions; fixtures confer no production authority.
  - PostgreSQL migration upgrade/replay (`0005`→`0006`), role/RLS isolation, cross-account denial, blocked/deletion-pending/erased accounts, and concurrent attestation/revocation/deletion recheck under transactional locks pass.
  - Verified adult in a supported market with current qualified policy is admitted; missing market/attestation, unsupported market, below-threshold/unknown age, or missing/malformed/unqualified/revoked policy is denied with coarse outcomes. Policy change/rollback re-evaluates immediately; no age or market inference from IP, locale, email or provider profile.
  - Fastify/gateway/Worker tests cover same-origin/gateway/CSRF/Fetch Metadata/body-limit/rate-limit/deadline/no-store behavior, redacted logs and unchanged privacy withdrawal availability; accessible browser states pass at mobile/desktop with zero axe violations; `pnpm check`, `test:postgres`, `pnpm audit --prod --json` and relevant local benchmarks pass.
- **Security requirements:** Fail closed on missing, stale, malformed, foreign-environment or unqualified eligibility policy; minimal evidence and policy reference only; no raw evidence, cookies, tokens, IPs or account identifiers in logs; server-only policy authority (browser never supplies market/age authority); strict account isolation; restricted database role and RLS; unchanged privacy rights/withdrawal routes; optional analytics consent is never required for checkout, entitlement or eligibility; missing required purchase-policy acceptance must never authorize a real purchase.
- **Explicit exclusions:** Younger/minor and guardian-required paths, guardian permission withdrawal and age-assurance vendor/KYC procurement; opening public signup or relaxing Clerk invite-only enrollment; checkout, payment, entitlement/RS-005 commerce implementation; downstream AI/job consumer integration beyond the reusable eligibility decision; legal market/age copy and approvals; purchase-policy acceptance (remains RS-004 Topic 3.2, optional/nullable isolated-test seam only); seller cutover and configuration rollback redesign; hosted deployment or production activation; consolidating commercial topics.

---

## 12. Recommended implementation sequence after approval

1. **Approve and refine the bounded RS-002 Topic 8.1 eligibility scope first:** Confirm the proposed scope, exclusions and configuration ownership above before changing the topic spec or code. Re-read [RS-002](docs/specs/v1.0/RS-002.md), [Topic 8.1](docs/specs/commercial/part-c/08/8.1.md), [RS-003](docs/specs/v1.0/RS-003.md), the [RS-002 coverage row](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-002), [RS-002 tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md#rs-002) and the [configuration review requirements](EXECUTION-PLAN.md#configuration-code-review-requirements).
2. **Extend shared config & contract:** Add strict eligibility policy, capability and draft/publication validation with synthetic nonproduction fixtures only.
3. **Add restricted persistence & migration:** Add minimal eligibility fields/functions over `accounts.market` / `accounts.adult_attested_at`, restricted runtime role/RLS, and `0005`→`0006` upgrade/replay tests.
4. **Implement server decision, attestation seam and closed UI states:** Evaluate after session verification, recheck within transactions, expose coarse outcomes and keep withdrawal/recovery identity paths available.
5. **Validate and record evidence:** Run `pnpm check`, `TEST_DATABASE_URL=... pnpm --filter @resume-studio/db test:postgres`, `pnpm audit --prod --json` and browser/axe checks for changed UI; update the Topic 8.1 spec, RS-002 coverage/tickets, readiness, index and handoff without closing hosted gates.
6. **Then proceed to RS-005:** Only after this prerequisite lands, implement **RS-005 · Verified checkout and 30-day pass** ([#5](https://github.com/Neumaan/reziai/issues/5)) covering [12.1](docs/specs/commercial/part-e/12/12.1.md) ([#117](https://github.com/Neumaan/reziai/issues/117)), [12.6](docs/specs/commercial/part-e/12/12.6.md) ([#122](https://github.com/Neumaan/reziai/issues/122)), [6.6](docs/specs/commercial/part-c/06/6.6.md) ([#61](https://github.com/Neumaan/reziai/issues/61)) and [7.3](docs/specs/commercial/part-c/07/7.3.md) ([#69](https://github.com/Neumaan/reziai/issues/69)). Preserve the strict `rollbackSettings` catalog guard and add dedicated `withCurrentOwner` + reconciliation authorization for seller cutover; keep Topic 3.2 purchase acceptance as an optional/nullable isolated seam where missing required acceptance can never authorize real purchases; optional analytics consent must never gate checkout or entitlement.

---

## 13. Important local environment context

- **Node & pnpm toolchain:** Node `v22.24.0` is at `/home/oem/.nvm/versions/node/v22.24.0/bin`; `pnpm 10.33.4` is activated there via `corepack enable pnpm` / `corepack prepare pnpm@10.33.4 --activate`. The older `/tmp/rezi-toolchain/node-v22.23.4-linux-x64` path is no longer present.
- **Local PostgreSQL 16.16:** Binaries extracted from the Ubuntu `postgresql-16` package are in `/tmp/rezi-toolchain/postgres/usr/lib/postgresql/16/bin` with shared libraries in `/tmp/rezi-toolchain/postgres/usr/lib/x86_64-linux-gnu` (`initdb`, `pg_ctl`, `postgres`; no `psql` CLI). Data directory `/tmp/rezi-toolchain/pg-data`, socket `/tmp/rezi-toolchain/pg-socket`, log `/tmp/rezi-toolchain/postgres.log`, listening on `127.0.0.1:54329` (trust auth for `oem` locally). Test database: `postgresql://oem@127.0.0.1:54329/resume_studio_topic151`. Start it with:
  ```sh
  export LD_LIBRARY_PATH=/tmp/rezi-toolchain/postgres/usr/lib/x86_64-linux-gnu
  /tmp/rezi-toolchain/postgres/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/rezi-toolchain/pg-data -l /tmp/rezi-toolchain/postgres.log -o "-k /tmp/rezi-toolchain/pg-socket -p 54329 -h 127.0.0.1" start
  ```
- **Browser & accessibility tooling:** The earlier Topic 15.1 `axe-core`/headless Chromium harness was an ephemeral out-of-repository script (`check-privacy-browser.mjs`) and is not retained in `/tmp` or Git; re-create it outside the repository if browser verification is needed again.
- **GitHub authentication:** `gh auth status` reports account `Bijewar` has an invalid token. Pushing local commits and verifying remote CI requires re-authentication (`gh auth login -h github.com`).
